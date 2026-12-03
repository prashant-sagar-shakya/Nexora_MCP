import "dotenv/config";
import { Redis } from "ioredis";
import { createHash } from "node:crypto";

interface MemoryEntry {
    value: string;
    expiresAt: number;
}

export interface CacheMetrics {
    backend: "redis" | "memory-fallback";
    redisConfigured: boolean;
    redisTarget: string;
    hits: number;
    misses: number;
    hitRatePct: number;
    dbQueriesSaved: number;
    llmCallsSaved: number;
    estimatedTokensSaved: number;
    fastModelCalls: number;
    proModelCalls: number;
    geminiFallbacks: number;
    ollamaFallbacks: number;
    memoryEntries: number;
}

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const MAX_MEMORY_ENTRIES = 300;
const L1_HOT_TTL_MS = 4000;

class HybridCostCache {
    private redis: Redis | null = null;
    private redisReady = false;
    private loggedFallback = false;
    private readonly memory = new Map<string, MemoryEntry>();
    private readonly inFlight = new Map<string, Promise<unknown>>();
    private tasksVersion = 1;

    private metrics = {
        hits: 0,
        misses: 0,
        dbQueriesSaved: 0,
        llmCallsSaved: 0,
        estimatedTokensSaved: 0,
        fastModelCalls: 0,
        proModelCalls: 0,
        geminiFallbacks: 0,
        ollamaFallbacks: 0,
    };

    constructor() {
        if (!REDIS_URL) return;

        try {
            this.redis = new Redis(REDIS_URL, {
                lazyConnect: true,
                connectTimeout: 1200,
                maxRetriesPerRequest: 1,
                enableOfflineQueue: false,
                retryStrategy: (times) => Math.min(times * 1500, 15000),
            });

            this.redis.on("ready", () => {
                this.redisReady = true;
                this.loggedFallback = false;
                console.log(`[cache] Redis connected (${this.getSafeRedisTarget()})`);
            });

            this.redis.on("close", () => {
                this.redisReady = false;
            });

            this.redis.on("error", () => {
                this.redisReady = false;
                if (!this.loggedFallback) {
                    this.loggedFallback = true;
                    console.log(
                        `[cache] Redis unavailable at ${this.getSafeRedisTarget()} — running on L1 in-memory LRU fallback`,
                    );
                }
            });

            // Non-blocking initial connection attempt
            void this.redis.connect().catch(() => {});
        } catch {
            this.redis = null;
        }
    }

    getSafeRedisTarget(): string {
        if (!REDIS_URL) return "disabled";
        try {
            const parsed = new URL(REDIS_URL);
            return `${parsed.hostname}:${parsed.port || "6379"}`;
        } catch {
            return "configured";
        }
    }

    isRedisReady(): boolean {
        return Boolean(this.redis && this.redisReady && this.redis.status === "ready");
    }

    private setMemory(key: string, value: string, ttlMs: number): void {
        if (this.memory.size >= MAX_MEMORY_ENTRIES) {
            const oldestKey = this.memory.keys().next().value;
            if (oldestKey !== undefined) {
                this.memory.delete(oldestKey);
            }
        }
        // Refresh insertion order for LRU behavior
        this.memory.delete(key);
        this.memory.set(key, { value, expiresAt: Date.now() + ttlMs });
    }

    private getMemory(key: string): string | null {
        const entry = this.memory.get(key);
        if (!entry) return null;
        if (Date.now() > entry.expiresAt) {
            this.memory.delete(key);
            return null;
        }
        // Refresh LRU order
        this.memory.delete(key);
        this.memory.set(key, entry);
        return entry.value;
    }

    async getJson<T>(key: string): Promise<T | null> {
        const memRaw = this.getMemory(key);
        if (memRaw !== null) {
            this.metrics.hits++;
            return JSON.parse(memRaw) as T;
        }

        if (this.isRedisReady() && this.redis) {
            try {
                const raw = await this.redis.get(key);
                if (raw !== null) {
                    this.metrics.hits++;
                    this.setMemory(key, raw, L1_HOT_TTL_MS);
                    return JSON.parse(raw) as T;
                }
            } catch {
                // Fall through to miss
            }
        }

        this.metrics.misses++;
        return null;
    }

    async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
        const serialized = JSON.stringify(value);
        const l1Ttl = this.isRedisReady()
            ? Math.min(L1_HOT_TTL_MS, ttlSeconds * 1000)
            : ttlSeconds * 1000;
        this.setMemory(key, serialized, l1Ttl);

        if (this.isRedisReady() && this.redis) {
            try {
                await this.redis.set(key, serialized, "EX", ttlSeconds);
            } catch {
                // Keep L1 cache valid even if Redis write fails
            }
        }
    }

    async del(...keys: string[]): Promise<void> {
        for (const k of keys) {
            this.memory.delete(k);
        }
        if (this.isRedisReady() && this.redis && keys.length > 0) {
            try {
                await this.redis.del(...keys);
            } catch {
                // Ignore transient Redis error
            }
        }
    }

    /**
     * Single-flight cache loader: prevents concurrent cache stampedes
     * against PostgreSQL or Groq LLM API.
     */
    async getOrSet<T>(
        key: string,
        ttlSeconds: number,
        loader: () => Promise<T>,
        kind: "db" | "llm" = "db",
    ): Promise<{ value: T; cached: boolean }> {
        const hit = await this.getJson<T>(key);
        if (hit !== null) {
            if (kind === "db") this.metrics.dbQueriesSaved++;
            if (kind === "llm") this.recordLlmSaved(1800);
            return { value: hit, cached: true };
        }

        const existingFlight = this.inFlight.get(key) as Promise<T> | undefined;
        if (existingFlight) {
            const value = await existingFlight;
            if (kind === "db") this.metrics.dbQueriesSaved++;
            return { value, cached: true };
        }

        const flight = loader()
            .then(async (fresh) => {
                await this.setJson(key, fresh, ttlSeconds);
                return fresh;
            })
            .finally(() => {
                this.inFlight.delete(key);
            });

        this.inFlight.set(key, flight);
        const value = await flight;
        return { value, cached: false };
    }

    async bumpTasksVersion(): Promise<number> {
        this.tasksVersion++;
        if (this.isRedisReady() && this.redis) {
            try {
                this.tasksVersion = await this.redis.incr("tasks:version");
            } catch {
                // Keep in-process version
            }
        }
        return this.tasksVersion;
    }

    async getTasksVersion(): Promise<number> {
        if (this.isRedisReady() && this.redis) {
            try {
                const raw = await this.redis.get("tasks:version");
                if (raw) this.tasksVersion = Number(raw) || this.tasksVersion;
            } catch {
                // Use local fallback
            }
        }
        return this.tasksVersion;
    }

    recordLlmSaved(estimatedTokens = 1800): void {
        this.metrics.llmCallsSaved++;
        this.metrics.estimatedTokensSaved += estimatedTokens;
    }

    recordModelRoute(tier: "fast" | "pro"): void {
        if (tier === "fast") this.metrics.fastModelCalls++;
        else this.metrics.proModelCalls++;
    }

    recordGeminiFallback(): void {
        this.metrics.geminiFallbacks++;
    }

    recordOllamaFallback(): void {
        this.metrics.ollamaFallbacks++;
    }

    getMetrics(): CacheMetrics {
        const totalLookups = this.metrics.hits + this.metrics.misses;
        const hitRatePct =
            totalLookups > 0 ? Math.round((this.metrics.hits / totalLookups) * 100) : 0;

        return {
            backend: this.isRedisReady() ? "redis" : "memory-fallback",
            redisConfigured: Boolean(REDIS_URL),
            redisTarget: this.getSafeRedisTarget(),
            hits: this.metrics.hits,
            misses: this.metrics.misses,
            hitRatePct,
            dbQueriesSaved: this.metrics.dbQueriesSaved,
            llmCallsSaved: this.metrics.llmCallsSaved,
            estimatedTokensSaved: this.metrics.estimatedTokensSaved,
            fastModelCalls: this.metrics.fastModelCalls,
            proModelCalls: this.metrics.proModelCalls,
            geminiFallbacks: this.metrics.geminiFallbacks,
            ollamaFallbacks: this.metrics.ollamaFallbacks,
            memoryEntries: this.memory.size,
        };
    }

    async close(): Promise<void> {
        if (this.redis) {
            await this.redis.quit().catch(() => {});
        }
    }
}

export const cache = new HybridCostCache();

export function hashCacheKey(...parts: string[]): string {
    return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24);
}

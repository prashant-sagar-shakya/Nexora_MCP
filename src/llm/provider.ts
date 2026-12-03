import "dotenv/config";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatGroq } from "@langchain/groq";
import { ChatOllama } from "@langchain/ollama";
import { cache } from "../cache/redis.js";

export const GROQ_PRO_MODEL = process.env.GROQ_MODEL ?? "openai/gpt-oss-120b";
export const GROQ_FAST_MODEL = process.env.GROQ_FAST_MODEL ?? "qwen/qwen3.8-27b";
export const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
export const GEMINI_IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL ?? "gemini-2.5-flash-image";
export const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
export const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? "qwen3.5:2b-q4_K_M";

let activeModelState: { provider: "groq" | "gemini" | "ollama"; model: string } = process.env.GROQ_API_KEY
    ? { provider: "groq", model: GROQ_FAST_MODEL }
    : process.env.GOOGLE_API_KEY
      ? { provider: "gemini", model: GEMINI_MODEL }
      : { provider: "ollama", model: OLLAMA_MODEL };

export function reportActiveModel(provider: "groq" | "gemini" | "ollama", model: string): void {
    activeModelState = { provider, model };
}

export function getActiveModelInfo(): {
    provider: "groq" | "gemini" | "ollama";
    model: string;
    fastModel: string;
    proModel: string;
    geminiModel: string;
    ollamaModel: string;
} {
    if (isGroqCoolingDown()) {
        if (process.env.GOOGLE_API_KEY && !isGeminiCoolingDown()) {
            return {
                provider: "gemini",
                model: GEMINI_MODEL,
                fastModel: GROQ_FAST_MODEL,
                proModel: GROQ_PRO_MODEL,
                geminiModel: GEMINI_MODEL,
                ollamaModel: OLLAMA_MODEL,
            };
        }
        return {
            provider: "ollama",
            model: OLLAMA_MODEL,
            fastModel: GROQ_FAST_MODEL,
            proModel: GROQ_PRO_MODEL,
            geminiModel: GEMINI_MODEL,
            ollamaModel: OLLAMA_MODEL,
        };
    }
    return {
        provider: activeModelState.provider,
        model: activeModelState.model,
        fastModel: GROQ_FAST_MODEL,
        proModel: GROQ_PRO_MODEL,
        geminiModel: GEMINI_MODEL,
        ollamaModel: OLLAMA_MODEL,
    };
}

const DEFAULT_COOLDOWN_MS = Number(process.env.GROQ_COOLDOWN_MS ?? 60_000);
let groqCooldownUntil = 0;
let geminiCooldownUntil = 0;

export function isGroqCoolingDown(): boolean {
    const forced = process.env.LLM_PROVIDER?.toLowerCase();
    return forced === "gemini" || forced === "ollama" || Date.now() < groqCooldownUntil;
}

export function isGeminiCoolingDown(): boolean {
    const forced = process.env.LLM_PROVIDER?.toLowerCase();
    return forced === "ollama" || Date.now() < geminiCooldownUntil;
}

export function getGroqCooldownRemainingSec(): number {
    return Math.max(0, Math.ceil((groqCooldownUntil - Date.now()) / 1000));
}

export function getGeminiCooldownRemainingSec(): number {
    return Math.max(0, Math.ceil((geminiCooldownUntil - Date.now()) / 1000));
}

export function isGroqFailoverError(error: unknown): boolean {
    const status =
        (error as { status?: number; lc_error_code?: string })?.status ??
        (error as { response?: { status?: number } })?.response?.status;
    if (status && [402, 413, 429, 500, 502, 503, 504, 529].includes(status)) {
        return true;
    }

    const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
    return (
        msg.includes("429") ||
        msg.includes("rate limit") ||
        msg.includes("rate_limit") ||
        msg.includes("too many requests") ||
        msg.includes("quota") ||
        msg.includes("tokens per minute") ||
        msg.includes("requests per minute") ||
        msg.includes("tokens per day") ||
        msg.includes("limit exceeded") ||
        msg.includes("limit reached") ||
        msg.includes("insufficient_quota") ||
        msg.includes("overloaded") ||
        msg.includes("service unavailable") ||
        msg.includes("groq_api_key") ||
        msg.includes("fetch failed") ||
        msg.includes("econnrefused") ||
        msg.includes("etimedout")
    );
}

export function markGroqCooldown(error?: unknown): number {
    let cooldownMs = DEFAULT_COOLDOWN_MS;
    const rawMsg = error instanceof Error ? error.message : String(error ?? "");
    const retryMatch = rawMsg.match(/try again in\s+([\d.]+)\s*(ms|s|m)/i);
    if (retryMatch) {
        const val = Number(retryMatch[1]);
        const unit = retryMatch[2].toLowerCase();
        if (Number.isFinite(val) && val > 0) {
            const parsedMs = unit === "m" ? val * 60_000 : unit === "s" ? val * 1000 : val;
            cooldownMs = Math.min(300_000, Math.max(10_000, Math.ceil(parsedMs)));
        }
    }

    groqCooldownUntil = Date.now() + cooldownMs;
    console.warn(
        `[LLM Tier 1 -> Groq LIMIT HIT] Rate/quota limit reached (cooldown ${Math.round(cooldownMs / 1000)}s) -> Switching to Tier 2: Gemini (${GEMINI_MODEL})`,
    );
    return cooldownMs;
}

export function markGeminiCooldown(error?: unknown): void {
    geminiCooldownUntil = Date.now() + DEFAULT_COOLDOWN_MS;
    const reason = error instanceof Error ? error.message : String(error ?? "unavailable");
    console.warn(
        `[LLM Tier 2 -> Gemini LIMIT HIT] ${reason.slice(0, 120)} -> Switching to Tier 3: Local Ollama (${OLLAMA_MODEL})`,
    );
}

export function createGroqModel(opts: {
    tier: "fast" | "pro";
    temperature?: number;
    maxTokens?: number;
}): ChatGroq {
    const modelName = opts.tier === "pro" ? GROQ_PRO_MODEL : GROQ_FAST_MODEL;
    cache.recordModelRoute(opts.tier);
    reportActiveModel("groq", modelName);
    return new ChatGroq({
        model: modelName,
        temperature: opts.temperature ?? 0,
        maxTokens: opts.maxTokens ?? 1024,
    });
}

export function createGeminiModel(opts: {
    temperature?: number;
    maxOutputTokens?: number;
} = {}): ChatGoogleGenerativeAI {
    reportActiveModel("gemini", GEMINI_MODEL);
    return new ChatGoogleGenerativeAI({
        model: GEMINI_MODEL,
        apiKey: process.env.GOOGLE_API_KEY,
        temperature: opts.temperature ?? 0.2,
        maxOutputTokens: opts.maxOutputTokens ?? 4096,
    });
}

export function createOllamaModel(opts: {
    temperature?: number;
    numPredict?: number;
    numCtx?: number;
} = {}): ChatOllama {
    reportActiveModel("ollama", OLLAMA_MODEL);
    return new ChatOllama({
        model: OLLAMA_MODEL,
        baseUrl: OLLAMA_BASE_URL,
        temperature: opts.temperature ?? 0.1,
        numPredict: opts.numPredict ?? 4096,
        numCtx: opts.numCtx ?? 16384,
        think: process.env.OLLAMA_THINK === "true",
    });
}

export async function checkOllamaHealth(): Promise<{
    available: boolean;
    modelInstalled: boolean;
    baseUrl: string;
    model: string;
}> {
    try {
        const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`, {
            signal: AbortSignal.timeout(900),
        });
        if (!res.ok) {
            return {
                available: false,
                modelInstalled: false,
                baseUrl: OLLAMA_BASE_URL,
                model: OLLAMA_MODEL,
            };
        }
        const data = (await res.json()) as { models?: Array<{ name?: string }> };
        const names = (data.models ?? []).map((m) => m.name ?? "");
        const targetBase = OLLAMA_MODEL.split(":")[0];
        const modelInstalled = names.some(
            (n) => n === OLLAMA_MODEL || n === `${targetBase}:latest` || n.startsWith(`${targetBase}:`),
        );
        return {
            available: true,
            modelInstalled,
            baseUrl: OLLAMA_BASE_URL,
            model: OLLAMA_MODEL,
        };
    } catch {
        return {
            available: false,
            modelInstalled: false,
            baseUrl: OLLAMA_BASE_URL,
            model: OLLAMA_MODEL,
        };
    }
}

export interface GeneratedImageResult {
    mimeType: string;
    base64: string;
    dataUrl: string;
    caption: string;
    modelUsed: string;
}

async function generateSvgArtworkFallback(prompt: string): Promise<GeneratedImageResult> {
    const svgSystemPrompt = `You are a Principal Vector Illustrator. Generate a rich, visually stunning, dark-mode SVG illustration for the user's prompt.
Return ONLY valid raw <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 560">...</svg> markup (no markdown fences, no commentary).
Use rich gradients (<defs><linearGradient>/<radialGradient>), layered geometric/organic paths, glowing neon strokes (#38bdf8, #818cf8, #10b981, #f59e0b), subtle stars/grid background (#050814 to #0f1b3d), and clean composition.`;

    const messages = [
        { role: "system" as const, content: svgSystemPrompt },
        { role: "user" as const, content: `Create a detailed vector illustration for: ${prompt}` },
    ];

    let rawText = "";
    let modelUsed = "svg-fallback";

    if (process.env.GROQ_API_KEY && !isGroqCoolingDown()) {
        try {
            const groq = createGroqModel({ tier: "pro", temperature: 0.35, maxTokens: 4096 });
            const res = await groq.invoke(messages);
            rawText = typeof res.content === "string" ? res.content : String(res.content ?? "");
            modelUsed = `${GROQ_PRO_MODEL} (SVG fallback)`;
        } catch (err) {
            if (isGroqFailoverError(err)) markGroqCooldown(err);
        }
    }

    if (!rawText && process.env.GOOGLE_API_KEY && !isGeminiCoolingDown()) {
        try {
            const gemini = createGeminiModel({ temperature: 0.35, maxOutputTokens: 4096 });
            const res = await gemini.invoke(messages);
            rawText = typeof res.content === "string" ? res.content : String(res.content ?? "");
            modelUsed = `${GEMINI_MODEL} (SVG fallback)`;
        } catch (err) {
            markGeminiCooldown(err);
        }
    }

    if (!rawText) {
        const ollama = createOllamaModel({ temperature: 0.3, numPredict: 3072 });
        const res = await ollama.invoke(messages);
        rawText = typeof res.content === "string" ? res.content : String(res.content ?? "");
        modelUsed = `${OLLAMA_MODEL} (SVG fallback)`;
    }

    const svgMatch = rawText.match(/<svg[\s\S]*<\/svg>/i);
    const svg = (
        svgMatch?.[0] ??
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 560"><rect width="800" height="560" fill="#050814"/><text x="400" y="280" fill="#38bdf8" font-family="sans-serif" font-size="24" text-anchor="middle">${prompt.replace(/[<>&]/g, "").slice(0, 50)}</text></svg>`
    ).trim();

    const base64 = Buffer.from(svg, "utf-8").toString("base64");
    return {
        mimeType: "image/svg+xml",
        base64,
        dataUrl: `data:image/svg+xml;base64,${base64}`,
        caption: `Vector artwork generated via ${modelUsed} (Gemini raster image quota unavailable)`,
        modelUsed,
    };
}

export async function generateImageWithGemini(prompt: string): Promise<GeneratedImageResult> {
    const apiKey = process.env.GOOGLE_API_KEY?.trim();
    if (!apiKey) {
        return generateSvgArtworkFallback(prompt);
    }

    const candidateModels = [
        GEMINI_IMAGE_MODEL,
        "gemini-3.1-flash-image",
        "gemini-3-pro-image",
    ].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

    for (const model of candidateModels) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const res = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    contents: [
                        {
                            role: "user",
                            parts: [{ text: prompt }],
                        },
                    ],
                    generationConfig: {
                        responseModalities: ["TEXT", "IMAGE"],
                    },
                }),
                signal: AbortSignal.timeout(45_000),
            });

            if (!res.ok) {
                continue;
            }

            const data = (await res.json()) as {
                candidates?: Array<{
                    content?: {
                        parts?: Array<{
                            text?: string;
                            inlineData?: { mimeType?: string; data?: string };
                        }>;
                    };
                }>;
            };

            const parts = data.candidates?.[0]?.content?.parts ?? [];
            const imagePart = parts.find((p) => p.inlineData?.data);
            const textPart = parts
                .filter((p) => typeof p.text === "string" && p.text.trim())
                .map((p) => p.text!.trim())
                .join(" ");

            if (imagePart?.inlineData?.data) {
                const mimeType = imagePart.inlineData.mimeType || "image/png";
                const base64 = imagePart.inlineData.data;
                reportActiveModel("gemini", model);
                return {
                    mimeType,
                    base64,
                    dataUrl: `data:${mimeType};base64,${base64}`,
                    caption: textPart || `Generated with ${model}`,
                    modelUsed: model,
                };
            }
        } catch {
            // Try next model or SVG fallback
        }
    }

    // Graceful fallback when Gemini image models hit free-tier 429 quota
    return generateSvgArtworkFallback(prompt);
}

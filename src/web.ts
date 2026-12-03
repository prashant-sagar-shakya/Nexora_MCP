import "dotenv/config";
import { Client } from "@prefecthq/fastmcp-ts/client";
import { sql } from "drizzle-orm";
import JSZip from "jszip";
import { timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
    AgentInvokeResult,
    createTaskAgent,
    DEFAULT_FAST_GROQ_MODEL,
    DEFAULT_GROQ_MODEL,
    TaskAgentHandle,
} from "./agent.js";
import { cache } from "./cache/redis.js";
import { closeDatabase, db } from "./db/database.js";
import { TaskPriority, TaskResultFile, TaskStatus } from "./db/schema.js";
import { startAutonomousTask, taskEvents } from "./executor.js";
import {
    checkOllamaHealth,
    GEMINI_MODEL,
    getActiveModelInfo,
    getGeminiCooldownRemainingSec,
    getGroqCooldownRemainingSec,
    isGeminiCoolingDown,
    isGroqCoolingDown,
} from "./llm/provider.js";
import {
    appendChatMessage,
    createChatSession,
    deleteChatMessage,
    deleteChatSession,
    ensureChatSession,
    getChatSessionWithMessages,
    listChatSessions,
    renameChatSession,
    updateChatMessage,
} from "./services/chat.js";
import {
    createTask,
    deleteTask,
    getAllTasks,
    getTaskById,
    TaskRecord,
    updateTaskDetails,
} from "./services/task.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const THREE_DIR = path.join(PROJECT_ROOT, "node_modules", "three");

const WEB_PORT = Number(process.env.WEB_PORT ?? process.env.PORT ?? 3001);
const WEB_HOST = process.env.WEB_HOST ?? "0.0.0.0";
const MCP_SERVER_URL = process.env.MCP_SERVER_URL ?? "http://127.0.0.1:3000/mcp";
const MCP_API_KEY = process.env.MCP_API_KEY?.trim();
const APP_ACCESS_KEY = process.env.APP_ACCESS_KEY?.trim();
const MAX_BODY_BYTES = 1_048_576; // 1 MB

const SECURITY_HEADERS: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const MIME_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
};

const taskPayloadSchema = z.object({
    title: z.string().trim().min(1, "Title is required").max(200),
    description: z.string().trim().min(1, "Description is required").max(4000),
    status: z.enum(TaskStatus.enumValues).default("todo"),
    priority: z.enum(TaskPriority.enumValues).default("medium"),
});

const chatPayloadSchema = z.object({
    message: z.string().trim().min(1, "Message cannot be empty").max(2000),
    threadId: z.string().uuid().optional(),
});

const sessionTitleSchema = z.object({
    title: z.string().trim().min(1, "Title is required").max(120),
});

const messageEditSchema = z.object({
    content: z.string().trim().min(1, "Content cannot be empty").max(16000),
});

class PayloadTooLargeError extends Error {}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(bucketKey: string, limit: number, windowMs = 60_000): boolean {
    const now = Date.now();
    if (rateBuckets.size > 5000) {
        for (const [k, v] of rateBuckets) {
            if (now > v.resetAt) rateBuckets.delete(k);
        }
    }
    const existing = rateBuckets.get(bucketKey);
    if (!existing || now > existing.resetAt) {
        rateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
        return true;
    }
    if (existing.count >= limit) return false;
    existing.count++;
    return true;
}

function getClientIp(req: IncomingMessage): string {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.trim()) {
        return forwarded.split(",")[0].trim();
    }
    return req.socket.remoteAddress ?? "unknown";
}

function constantTimeMatch(provided: string, expected: string): boolean {
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

function isAuthorizedApiRequest(req: IncomingMessage): boolean {
    if (!APP_ACCESS_KEY) return true;
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const apiKeyHeader =
        typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : "";
    const candidate = bearer || apiKeyHeader;
    if (!candidate) return false;
    return constantTimeMatch(candidate, APP_ACCESS_KEY);
}

let mcpClientPromise: Promise<Client> | null = null;
let agentPromise: Promise<TaskAgentHandle> | null = null;
const sseClients = new Set<ServerResponse>();

function broadcastSse(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
        if (!res.writableEnded) {
            res.write(payload);
        }
    }
}

taskEvents.on("task-update", (task: TaskRecord) => {
    broadcastSse("task-update", { task });
});

let lastVersionSeen = -1;
const syncTimer = setInterval(async () => {
    if (sseClients.size === 0) return;
    try {
        const version = await cache.getTasksVersion();
        if (version !== lastVersionSeen) {
            lastVersionSeen = version;
            const tasks = await getAllTasks();
            broadcastSse("tasks-sync", { tasks });
        }
    } catch {
        // Ignore transient cache/DB check errors
    }
}, 1500);

function connectMcp(): Promise<Client> {
    return Client.connect(MCP_SERVER_URL, MCP_API_KEY ? { auth: MCP_API_KEY } : undefined);
}

async function getMcpClient(): Promise<Client> {
    if (!mcpClientPromise) {
        mcpClientPromise = connectMcp().catch((err) => {
            mcpClientPromise = null;
            throw err;
        });
    }
    const client = await mcpClientPromise;
    if (!client.isConnected()) {
        mcpClientPromise = connectMcp().catch((err) => {
            mcpClientPromise = null;
            throw err;
        });
        return mcpClientPromise;
    }
    return client;
}

async function withMcpClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    try {
        const client = await getMcpClient();
        return await fn(client);
    } catch {
        mcpClientPromise = null;
        const client = await getMcpClient();
        return await fn(client);
    }
}

async function getAgent(): Promise<TaskAgentHandle> {
    if (!agentPromise) {
        agentPromise = createTaskAgent().catch((err) => {
            agentPromise = null;
            throw err;
        });
    }
    return agentPromise;
}

async function invokeAgentWithRetry(message: string, threadId: string): Promise<AgentInvokeResult> {
    try {
        const agent = await getAgent();
        return await agent.invoke(message, threadId);
    } catch {
        if (agentPromise) {
            const old = await agentPromise.catch(() => null);
            await old?.close().catch(() => {});
            agentPromise = null;
        }
        const agent = await getAgent();
        return await agent.invoke(message, threadId);
    }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, {
        ...SECURITY_HEADERS,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
    });
    res.end(json);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_BODY_BYTES) {
            throw new PayloadTooLargeError("Request body exceeds 1MB limit");
        }
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf-8").trim();
    if (!raw) return {};
    return JSON.parse(raw);
}

async function fetchTasksFromMcp(): Promise<TaskRecord[]> {
    return getAllTasks();
}

function resolveTaskFiles(task: TaskRecord): TaskResultFile[] {
    if (Array.isArray(task.resultFiles) && task.resultFiles.length > 0) {
        return task.resultFiles;
    }
    if (task.resultContent) {
        const ext =
            task.resultType === "image"
                ? "generated-image.png"
                : task.resultType === "svg"
                  ? "diagram.svg"
                  : task.resultType === "html"
                    ? "index.html"
                    : "result.md";
        return [{ path: ext, content: task.resultContent, language: task.resultType ?? "markdown" }];
    }
    return [];
}

function decodeFileContentToBuffer(content: string): { buffer: Buffer; mimeType?: string } {
    const dataUrlMatch = content.match(/^data:([^;]+);base64,([\s\S]+)$/);
    if (dataUrlMatch) {
        return {
            mimeType: dataUrlMatch[1],
            buffer: Buffer.from(dataUrlMatch[2], "base64"),
        };
    }
    return { buffer: Buffer.from(content, "utf-8") };
}

async function serveStaticFile(res: ServerResponse, baseDir: string, relPath: string): Promise<boolean> {
    const safeRel = relPath.replace(/^\/+/, "");
    const resolved = path.resolve(baseDir, safeRel);
    const normalizedBase = path.resolve(baseDir) + path.sep;
    if (resolved !== path.resolve(baseDir) && !resolved.startsWith(normalizedBase)) {
        sendJson(res, 403, { error: "Forbidden" });
        return true;
    }

    try {
        const info = await stat(resolved);
        if (!info.isFile()) return false;
        const ext = path.extname(resolved).toLowerCase();
        const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
        const content = await readFile(resolved);
        const cacheControl =
            relPath.startsWith("build/") || relPath.startsWith("examples/")
                ? "public, max-age=86400"
                : "no-store";
        res.writeHead(200, {
            ...SECURITY_HEADERS,
            "content-type": contentType,
            "cache-control": cacheControl,
        });
        res.end(content);
        return true;
    } catch {
        return false;
    }
}

async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    searchParams: URLSearchParams,
): Promise<void> {
    const method = req.method ?? "GET";
    const ip = getClientIp(req);

    if (!isAuthorizedApiRequest(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
    }

    if (!checkRateLimit(`api:${ip}`, Number(process.env.WEB_RATE_LIMIT ?? 120))) {
        sendJson(res, 429, { error: "Too many requests. Please slow down." });
        return;
    }

    if (pathname === "/api/events" && method === "GET") {
        res.writeHead(200, {
            ...SECURITY_HEADERS,
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);

        const keepAlive = setInterval(() => {
            if (!res.writableEnded) res.write(": ping\n\n");
        }, 15000);

        req.on("close", () => {
            clearInterval(keepAlive);
            sseClients.delete(res);
        });
        return;
    }

    if (pathname === "/api/status" && method === "GET") {
        let mcpConnected = false;
        let tools: Array<{ name: string; description?: string; inputSchema?: unknown }> = [];
        let tasks: TaskRecord[] = [];
        let mcpError: string | null = null;

        try {
            const [listedTools, fetchedTasks] = await Promise.all([
                withMcpClient((client) => client.listTools()),
                fetchTasksFromMcp(),
            ]);
            mcpConnected = true;
            tools = listedTools.map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
            }));
            tasks = fetchedTasks;
        } catch (err) {
            mcpError = err instanceof Error ? err.message : String(err);
            tasks = await getAllTasks().catch(() => []);
        }

        const counts = {
            total: tasks.length,
            todo: tasks.filter((t) => t.status === "todo").length,
            in_progress: tasks.filter((t) => t.status === "in_progress").length,
            completed: tasks.filter((t) => t.status === "completed").length,
        };

        const ollama = await checkOllamaHealth();
        const activeInfo = getActiveModelInfo();

        sendJson(res, 200, {
            ok: mcpConnected,
            mcpConnected,
            mcpUrl: MCP_SERVER_URL,
            mcpError,
            serverTime: new Date().toISOString(),
            activeModel: activeInfo.model,
            activeProvider: activeInfo.provider,
            groqConfigured: Boolean(process.env.GROQ_API_KEY),
            groqCoolingDown: isGroqCoolingDown(),
            groqCooldownSec: getGroqCooldownRemainingSec(),
            geminiConfigured: Boolean(process.env.GOOGLE_API_KEY),
            geminiCoolingDown: isGeminiCoolingDown(),
            geminiCooldownSec: getGeminiCooldownRemainingSec(),
            geminiModel: GEMINI_MODEL,
            ollama,
            model: activeInfo.fastModel,
            proModel: activeInfo.proModel,
            cache: cache.getMetrics(),
            tools,
            counts,
        });
        return;
    }

    if (pathname === "/api/cache" && method === "GET") {
        sendJson(res, 200, { cache: cache.getMetrics() });
        return;
    }

    if (pathname === "/api/tasks" && method === "GET") {
        const tasks = await fetchTasksFromMcp();
        sendJson(res, 200, { tasks });
        return;
    }

    if (pathname === "/api/tasks" && method === "POST") {
        const body = taskPayloadSchema.parse(await readJsonBody(req));
        let createdPayload: unknown;
        try {
            const result = await withMcpClient((client) => client.callTool("create-task", body));
            if (result.isError) {
                sendJson(res, 400, { error: "Failed to create task", details: result.content });
                return;
            }
            createdPayload = result.structuredContent ?? { message: "Task created" };
        } catch {
            const [newTask] = await createTask(body);
            createdPayload = { message: "Task created successfully", task: newTask };
        }
        const tasks = await fetchTasksFromMcp();
        broadcastSse("tasks-sync", { tasks });
        sendJson(res, 201, createdPayload);
        return;
    }

    const rawMatch = pathname.match(/^\/api\/tasks\/([0-9a-fA-F-]+)\/raw$/);
    if (rawMatch && method === "GET") {
        const id = z.string().uuid().parse(rawMatch[1]);
        const task = await getTaskById(id);
        if (!task || !task.resultContent) {
            sendJson(res, 404, { error: "Task result not found" });
            return;
        }
        const decoded = decodeFileContentToBuffer(task.resultContent);
        const looksLikeSvg =
            task.resultType === "svg" || /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(task.resultContent);
        const contentType =
            decoded.mimeType ??
            (looksLikeSvg
                ? "image/svg+xml; charset=utf-8"
                : task.resultType === "html"
                  ? "text/html; charset=utf-8"
                  : "text/plain; charset=utf-8");
        res.writeHead(200, {
            ...SECURITY_HEADERS,
            "content-type": contentType,
            "cache-control": "public, max-age=3600",
        });
        res.end(decoded.buffer);
        return;
    }

    const downloadMatch = pathname.match(/^\/api\/tasks\/([0-9a-fA-F-]+)\/download$/);
    if (downloadMatch && method === "GET") {
        const id = z.string().uuid().parse(downloadMatch[1]);
        const task = await getTaskById(id);
        if (!task) {
            sendJson(res, 404, { error: "Task not found" });
            return;
        }
        const files = resolveTaskFiles(task);
        if (files.length === 0) {
            sendJson(res, 400, { error: "No build files generated for this task yet" });
            return;
        }

        const slug =
            task.title
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-|-$/g, "") || "task-project";

        if (files.length === 1) {
            const single = files[0];
            const filename = path.basename(single.path) || `${slug}.txt`;
            const decoded = decodeFileContentToBuffer(single.content);
            res.writeHead(200, {
                ...SECURITY_HEADERS,
                "content-type": decoded.mimeType ?? "application/octet-stream",
                "content-disposition": `attachment; filename="${filename}"`,
                "cache-control": "no-store",
            });
            res.end(decoded.buffer);
            return;
        }

        const zip = new JSZip();
        for (const file of files) {
            const cleanPath = file.path.replace(/^\/+/, "").replace(/\.\./g, "");
            if (cleanPath) {
                zip.file(cleanPath, decodeFileContentToBuffer(file.content).buffer);
            }
        }
        const zipBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
        res.writeHead(200, {
            ...SECURITY_HEADERS,
            "content-type": "application/zip",
            "content-disposition": `attachment; filename="${slug}.zip"`,
            "cache-control": "no-store",
        });
        res.end(zipBuffer);
        return;
    }

    const startMatch = pathname.match(/^\/api\/tasks\/([0-9a-fA-F-]+)\/start$/);
    if (startMatch && method === "POST") {
        if (!checkRateLimit(`llm:${ip}`, Number(process.env.LLM_RATE_LIMIT ?? 20))) {
            sendJson(res, 429, { error: "Rate limit exceeded for autonomous task runs." });
            return;
        }
        const id = z.string().uuid().parse(startMatch[1]);
        const force = searchParams.get("force") === "true";
        const { started, queued, task } = await startAutonomousTask(id, { force });
        sendJson(res, 200, { started, queued: Boolean(queued), task });
        return;
    }

    const taskIdMatch = pathname.match(/^\/api\/tasks\/([0-9a-fA-F-]+)$/);
    if (taskIdMatch) {
        const id = z.string().uuid().parse(taskIdMatch[1]);
        if (method === "PUT" || method === "PATCH") {
            const body = taskPayloadSchema.parse(await readJsonBody(req));
            let updatedPayload: unknown;
            try {
                const result = await withMcpClient((client) =>
                    client.callTool("update-task", { id, ...body }),
                );
                if (result.isError) {
                    sendJson(res, 404, { error: "Task update failed", details: result.content });
                    return;
                }
                updatedPayload = result.structuredContent ?? { message: "Task updated" };
            } catch {
                const updated = await updateTaskDetails(id, body);
                if (!updated) {
                    sendJson(res, 404, { error: "Task not found" });
                    return;
                }
                updatedPayload = { message: "Task updated successfully", task: updated };
            }
            const tasks = await fetchTasksFromMcp();
            broadcastSse("tasks-sync", { tasks });
            sendJson(res, 200, updatedPayload);
            return;
        }
        if (method === "DELETE") {
            let deletedPayload: unknown;
            try {
                const result = await withMcpClient((client) => client.callTool("delete-task", { id }));
                if (result.isError) {
                    sendJson(res, 404, { error: "Task delete failed", details: result.content });
                    return;
                }
                deletedPayload = result.structuredContent ?? { message: "Task deleted" };
            } catch {
                const deleted = await deleteTask(id);
                if (!deleted) {
                    sendJson(res, 404, { error: "Task not found" });
                    return;
                }
                deletedPayload = { message: "Task deleted successfully", task: deleted };
            }
            const tasks = await fetchTasksFromMcp();
            broadcastSse("tasks-sync", { tasks });
            sendJson(res, 200, deletedPayload);
            return;
        }
    }

    // Chat Sessions & Messages CRUD (PostgreSQL)
    if (pathname === "/api/chat/sessions" && method === "GET") {
        const sessions = await listChatSessions();
        sendJson(res, 200, { sessions });
        return;
    }

    if (pathname === "/api/chat/sessions" && method === "POST") {
        const raw = (await readJsonBody(req)) as { title?: string };
        const title = typeof raw?.title === "string" && raw.title.trim() ? raw.title : "New Chat";
        const session = await createChatSession(title);
        sendJson(res, 201, { session });
        return;
    }

    const sessionIdMatch = pathname.match(/^\/api\/chat\/sessions\/([0-9a-fA-F-]+)$/);
    if (sessionIdMatch) {
        const id = z.string().uuid().parse(sessionIdMatch[1]);
        if (method === "GET") {
            const data = await getChatSessionWithMessages(id);
            if (!data) {
                sendJson(res, 404, { error: "Chat session not found" });
                return;
            }
            sendJson(res, 200, data);
            return;
        }
        if (method === "PATCH") {
            const { title } = sessionTitleSchema.parse(await readJsonBody(req));
            const updated = await renameChatSession(id, title);
            if (!updated) {
                sendJson(res, 404, { error: "Chat session not found" });
                return;
            }
            sendJson(res, 200, { session: updated });
            return;
        }
        if (method === "DELETE") {
            const deleted = await deleteChatSession(id);
            if (!deleted) {
                sendJson(res, 404, { error: "Chat session not found" });
                return;
            }
            sendJson(res, 200, { deleted });
            return;
        }
    }

    const messageIdMatch = pathname.match(/^\/api\/chat\/messages\/([0-9a-fA-F-]+)$/);
    if (messageIdMatch) {
        const id = z.string().uuid().parse(messageIdMatch[1]);
        if (method === "PATCH") {
            const { content } = messageEditSchema.parse(await readJsonBody(req));
            const updated = await updateChatMessage(id, content);
            if (!updated) {
                sendJson(res, 404, { error: "Chat message not found" });
                return;
            }
            sendJson(res, 200, { message: updated });
            return;
        }
        if (method === "DELETE") {
            const deleted = await deleteChatMessage(id);
            if (!deleted) {
                sendJson(res, 404, { error: "Chat message not found" });
                return;
            }
            sendJson(res, 200, { deleted });
            return;
        }
    }

    if (pathname === "/api/chat" && method === "POST") {
        if (!checkRateLimit(`llm:${ip}`, Number(process.env.LLM_RATE_LIMIT ?? 20))) {
            sendJson(res, 429, { error: "Rate limit exceeded for AI chat. Please wait a minute." });
            return;
        }
        const { message, threadId } = chatPayloadSchema.parse(await readJsonBody(req));
        const session = await ensureChatSession(threadId, message.slice(0, 56));
        const userMessage = await appendChatMessage({
            sessionId: session.id,
            role: "user",
            content: message,
        });

        const result = await invokeAgentWithRetry(message, session.id);
        const assistantMessage = await appendChatMessage({
            sessionId: session.id,
            role: "assistant",
            content: result.reply,
            modelUsed: result.modelUsed,
            provider: result.provider,
        });

        const tasks = await fetchTasksFromMcp();
        broadcastSse("tasks-sync", { tasks });
        sendJson(res, 200, {
            reply: result.reply,
            threadId: session.id,
            session,
            userMessage,
            assistantMessage,
            model: result.modelUsed,
            provider: result.provider,
            tasks,
        });
        return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
}

const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = reqUrl.pathname;

    try {
        if (pathname === "/healthz") {
            try {
                await db.execute(sql`SELECT 1`);
                sendJson(res, 200, {
                    status: "ok",
                    db: "connected",
                    cache: cache.getMetrics().backend,
                    uptimeSec: Math.round(process.uptime()),
                });
            } catch (err) {
                sendJson(res, 503, {
                    status: "error",
                    db: "disconnected",
                    error: err instanceof Error ? err.message : "Database unreachable",
                });
            }
            return;
        }

        if (pathname.startsWith("/api/")) {
            await handleApi(req, res, pathname, reqUrl.searchParams);
            return;
        }

        if (pathname === "/favicon.ico") {
            const served = await serveStaticFile(res, PUBLIC_DIR, "favicon.ico");
            if (!served) {
                res.writeHead(204, SECURITY_HEADERS);
                res.end();
            }
            return;
        }

        if (pathname.startsWith("/vendor/three/")) {
            const rel = pathname.slice("/vendor/three/".length);
            const served = await serveStaticFile(res, THREE_DIR, rel);
            if (!served) {
                sendJson(res, 404, { error: "Three.js asset not found" });
            }
            return;
        }

        const staticPath = pathname === "/" ? "index.html" : pathname.slice(1);
        const served = await serveStaticFile(res, PUBLIC_DIR, staticPath);
        if (!served) {
            const fallback = await serveStaticFile(res, PUBLIC_DIR, "index.html");
            if (!fallback) {
                sendJson(res, 404, { error: "Not found" });
            }
        }
    } catch (error) {
        if (error instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: error.message });
            return;
        }
        if (error instanceof SyntaxError) {
            sendJson(res, 400, { error: "Invalid JSON payload" });
            return;
        }
        if (error instanceof z.ZodError) {
            sendJson(res, 400, {
                error: "Validation failed",
                issues: error.issues,
            });
            return;
        }
        const message = error instanceof Error ? error.message : "Internal server error";
        sendJson(res, 500, { error: message });
    }
});

server.requestTimeout = 60_000;

server.listen(WEB_PORT, WEB_HOST, () => {
    const displayHost = WEB_HOST === "0.0.0.0" ? "localhost" : WEB_HOST;
    console.log(`Nexora 3D Workspace running at http://${displayHost}:${WEB_PORT}`);
    console.log(`Bridging MCP server at ${MCP_SERVER_URL}`);
});

async function shutdown(): Promise<void> {
    clearInterval(syncTimer);
    for (const res of sseClients) {
        res.end();
    }
    sseClients.clear();
    server.close();
    if (mcpClientPromise) {
        const client = await mcpClientPromise.catch(() => null);
        await client?.close().catch(() => {});
    }
    if (agentPromise) {
        const agent = await agentPromise.catch(() => null);
        await agent?.close().catch(() => {});
    }
    await cache.close().catch(() => {});
    await closeDatabase().catch(() => {});
    process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

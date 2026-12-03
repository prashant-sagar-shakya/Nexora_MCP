import "dotenv/config";
import {
    ErrorNormalizationMiddleware,
    FastMCP,
    RateLimitingMiddleware,
    TokenVerifier,
} from "@prefecthq/fastmcp-ts/server";
import { sql } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cache } from "./cache/redis.js";
import { closeDatabase, db } from "./db/database.js";
import { TaskPriority, TaskStatus } from "./db/schema.js";
import { startAutonomousTask } from "./executor.js";
import { generateImageWithGemini } from "./llm/provider.js";
import {
    createTask,
    deleteTask,
    getAllTasks,
    getTaskById,
    updateTaskDetails,
    updateTaskExecutionState,
} from "./services/task.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_FAVICON = path.resolve(__dirname, "..", "public", "favicon.ico");

const statusEnum = z.enum(TaskStatus.enumValues);
const priorityEnum = z.enum(TaskPriority.enumValues);

const mcpApiKey = process.env.MCP_API_KEY?.trim();

function constantTimeMatch(provided: string, expected: string): boolean {
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

const tokenVerifier: TokenVerifier | undefined = mcpApiKey
    ? {
          async verify(token: string) {
              if (!constantTimeMatch(token, mcpApiKey)) {
                  throw new Error("Invalid MCP API key");
              }
              return {
                  token,
                  clientId: "mcp-api-key-client",
                  scopes: ["tasks:read", "tasks:write"],
                  claims: {},
              };
          },
      }
    : undefined;

if (!mcpApiKey && process.env.NODE_ENV === "production") {
    console.warn("[security] MCP_API_KEY is unset in production — /mcp endpoint is unauthenticated.");
}

const corsOriginRaw = process.env.CORS_ORIGINS?.trim();
const corsOrigin =
    corsOriginRaw && corsOriginRaw !== "*"
        ? corsOriginRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : "*";

const allowedHosts = process.env.ALLOWED_HOSTS?.split(",").map((s) => s.trim()).filter(Boolean);
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean);

const mcp = new FastMCP({
    name: "task-manager",
    version: "1.0.0",
    ...(tokenVerifier ? { auth: tokenVerifier } : {}),
    middleware: [
        new ErrorNormalizationMiddleware(),
        new RateLimitingMiddleware(Number(process.env.MCP_RATE_LIMIT ?? 120), 60_000),
    ],
    http: {
        cors: {
            origin: corsOrigin,
        },
    },
    ...(allowedHosts?.length || allowedOrigins?.length
        ? {
              dnsRebinding: {
                  enabled: true,
                  ...(allowedHosts?.length ? { allowedHosts } : {}),
                  ...(allowedOrigins?.length ? { allowedOrigins } : {}),
              },
          }
        : {}),
});

// Create a new task
mcp.tool({
    name: "create-task",
    description: "Create a new task",
    input: z.object({
        title: z.string().trim().min(1).max(200).describe("The title of the task"),
        description: z.string().trim().min(1).max(4000).describe("The description of the task"),
        status: statusEnum.describe("The status of the task"),
        priority: priorityEnum.describe("The priority of the task"),
    }),
}, async ({ title, description, status, priority }) => {
    const [newTask] = await createTask({ title, description, status, priority });
    return { message: "Task created successfully", task: newTask };
});

// Get all tasks (omit heavy resultContent payload to save LLM tokens & context)
mcp.tool({
    name: "get-tasks",
    description: "Get all tasks (metadata, status, progress, and summary)",
}, async () => {
    const allTasks = await getAllTasks();
    const tasks = allTasks.map(({ resultContent, ...rest }) => ({
        ...rest,
        hasResult: Boolean(resultContent),
    }));
    return { message: "Tasks fetched successfully", tasks };
});

// Get a single task by id
mcp.tool({
    name: "get-task",
    description: "Get a single task by id",
    input: z.object({
        id: z.string().uuid().describe("The UUID of the task"),
    }),
}, async ({ id }) => {
    const task = await getTaskById(id);
    if (!task) {
        throw new Error(`Task not found for id: ${id}`);
    }
    return { message: "Task fetched successfully", task };
});

// Start autonomous execution for a task (todo -> in_progress -> completed)
mcp.tool({
    name: "start-task",
    description:
        "Start autonomous execution of a task by id so it progresses from todo through in_progress to completed and generates its result",
    input: z.object({
        id: z.string().uuid().describe("The UUID of the task to start"),
        force: z.boolean().optional().describe("Regenerate result even if already completed"),
    }),
}, async ({ id, force }) => {
    const { started, task } = await startAutonomousTask(id, { force });
    return {
        message: started ? "Task autonomous execution started" : "Task already running or completed",
        started,
        task,
    };
});

// Generate an AI image using Gemini and save it as a completed task
mcp.tool({
    name: "generate-image",
    description:
        "Generate an AI image from a prompt using Gemini, store it as a completed task, and return its imageUrl for Markdown display",
    input: z.object({
        prompt: z.string().trim().min(1).max(2000).describe("Detailed visual prompt for the image"),
        title: z.string().trim().min(1).max(200).optional().describe("Short task title"),
        priority: priorityEnum.optional().describe("Task priority"),
    }),
}, async ({ prompt, title, priority }) => {
    const img = await generateImageWithGemini(prompt);
    const taskTitle = title || `Image: ${prompt.slice(0, 64)}`;
    const ext = img.mimeType.includes("svg")
        ? "svg"
        : img.mimeType.includes("jpeg")
          ? "jpg"
          : img.mimeType.includes("webp")
            ? "webp"
            : "png";
    const slug =
        taskTitle
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || "generated-image";

    const [created] = await createTask({
        title: taskTitle,
        description: prompt,
        status: "completed",
        priority: priority ?? "medium",
    });

    const completed = await updateTaskExecutionState(created.id, {
        status: "completed",
        progress: 100,
        progressStage: `Completed (gemini:${img.modelUsed})`,
        resultType: "image",
        resultSummary: img.caption,
        resultContent: img.dataUrl,
        resultFiles: [{ path: `${slug}.${ext}`, content: img.dataUrl, language: img.mimeType }],
    });

    const taskId = completed?.id ?? created.id;
    return {
        message: "Image generated successfully",
        taskId,
        title: taskTitle,
        summary: img.caption,
        imageUrl: `/api/tasks/${taskId}/raw`,
    };
});

// Delete a task
mcp.tool({
    name: "delete-task",
    description: "Delete a task",
    input: z.object({
        id: z.string().uuid().describe("The UUID of the task"),
    }),
}, async ({ id }) => {
    const deletedTask = await deleteTask(id);
    if (!deletedTask) {
        throw new Error(`Task not found for id: ${id}`);
    }
    return { message: "Task deleted successfully", task: deletedTask };
});

// Update a task
mcp.tool({
    name: "update-task",
    description: "Update a task",
    input: z.object({
        id: z.string().uuid().describe("The UUID of the task"),
        title: z.string().trim().min(1).max(200).describe("The title of the task"),
        description: z.string().trim().min(1).max(4000).describe("The description of the task"),
        status: statusEnum.describe("The status of the task"),
        priority: priorityEnum.describe("The priority of the task"),
    }),
}, async ({ id, title, description, status, priority }) => {
    const updatedTask = await updateTaskDetails(id, { title, description, status, priority });
    if (!updatedTask) {
        throw new Error(`Task not found for id: ${id}`);
    }
    return { message: "Task updated successfully", task: updatedTask };
});

// Health & readiness probe verifying PostgreSQL connectivity
mcp.customRoute({ path: "/health", methods: ["GET"] }, async () => {
    try {
        await db.execute(sql`SELECT 1`);
        return Response.json({
            status: "ok",
            server: "task-manager",
            version: "1.0.0",
            mcpEndpoint: "/mcp",
            db: "connected",
            cache: cache.getMetrics().backend,
        });
    } catch (error) {
        return Response.json(
            {
                status: "error",
                db: "disconnected",
                error: error instanceof Error ? error.message : "Database check failed",
            },
            { status: 503 },
        );
    }
});

// Serve favicon from public/favicon.ico
mcp.customRoute({ path: "/favicon.ico", methods: ["GET"] }, async () => {
    try {
        const icon = await readFile(PUBLIC_FAVICON);
        return new Response(icon, {
            status: 200,
            headers: { "content-type": "image/x-icon", "cache-control": "public, max-age=86400" },
        });
    } catch {
        return new Response(null, { status: 204 });
    }
});

// Helpful landing page when someone visits http://localhost:3000/ in a browser
mcp.customRoute({ path: "/", methods: ["GET"] }, () => {
    const webUiUrl = process.env.WEB_UI_URL ?? "http://localhost:3001";
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/x-icon" href="/favicon.ico" />
  <title>Nexora MCP Server</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #070b19; color: #e2e8f0; font-family: system-ui, -apple-system, sans-serif; padding: 24px; }
    .card { max-width: 560px; background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 18px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); }
    h1 { margin: 0 0 8px; font-size: 1.5rem; color: #38bdf8; }
    p { line-height: 1.6; color: #94a3b8; }
    code { background: rgba(56, 189, 248, 0.12); color: #7dd3fc; padding: 2px 6px; border-radius: 6px; }
    a.btn { display: inline-block; margin-top: 14px; padding: 11px 18px; border-radius: 10px; background: linear-gradient(135deg, #0ea5e9, #6366f1); color: #fff; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Nexora MCP Server is Running</h1>
    <p>The Model Context Protocol endpoint is active at <code>/mcp</code> (Streamable HTTP JSON-RPC — meant for MCP clients, not direct browser GET).</p>
    <p>Health check: <code>/health</code></p>
    <a class="btn" href="${webUiUrl}">Open Nexora 3D Workspace &rarr;</a>
  </div>
</body>
</html>`;
    return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
    });
});

async function shutdown(): Promise<void> {
    await mcp.close().catch(() => {});
    await cache.close().catch(() => {});
    await closeDatabase().catch(() => {});
    process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// Start the server (HTTP by default; set MCP_TRANSPORT=stdio for stdio mode)
const transport = process.env.MCP_TRANSPORT === "stdio" ? "stdio" : "http";
const defaultHost = process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";
const host = process.env.MCP_HOST ?? defaultHost;
const port = Number(process.env.MCP_PORT ?? process.env.PORT ?? 3000);
const stateless = process.env.MCP_STATELESS === "true";

await mcp.run(
    transport === "stdio"
        ? { transport: "stdio" }
        : { transport: "http", host, port, stateless },
);

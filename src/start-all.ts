import "dotenv/config";
import { ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function startProcess(label: string, scriptRelPath: string): ChildProcess {
    const child = spawn(process.execPath, [path.join(PROJECT_ROOT, scriptRelPath)], {
        cwd: PROJECT_ROOT,
        stdio: "inherit",
        env: {
            ...process.env,
            NODE_ENV: process.env.NODE_ENV ?? "production",
        },
    });
    child.on("exit", (code, signal) => {
        if (signal !== "SIGINT" && signal !== "SIGTERM") {
            console.error(`[${label}] exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})`);
            process.exit(code ?? 1);
        }
    });
    return child;
}

console.log("Starting production MCP Task Server + 3D TaskVerse Web UI...");

const mcpProc = startProcess("mcp-server", "dist/server.js");
const webProc = startProcess("3d-web-ui", "dist/web.js");

function stopAll(): void {
    mcpProc.kill("SIGTERM");
    webProc.kill("SIGTERM");
    process.exit(0);
}

process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);

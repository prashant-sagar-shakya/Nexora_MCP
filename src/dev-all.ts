import "dotenv/config";
import { spawn, ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const tsxCli = path.join(PROJECT_ROOT, "node_modules", "tsx", "dist", "cli.mjs");

function startProcess(label: string, args: string[]): ChildProcess {
    const child = spawn(process.execPath, args, {
        cwd: PROJECT_ROOT,
        stdio: "inherit",
        env: process.env,
    });
    child.on("exit", (code, signal) => {
        if (signal !== "SIGINT" && signal !== "SIGTERM") {
            console.log(`[${label}] exited (code=${code ?? "null"}, signal=${signal ?? "none"})`);
        }
    });
    return child;
}

console.log("Starting MCP Task Server + 3D Web UI...");

const mcpProc = startProcess("mcp-server", [tsxCli, "src/server.ts"]);

const webProc = startProcess("3d-web-ui", [tsxCli, "src/web.ts"]);

function stopAll(): void {
    mcpProc.kill("SIGTERM");
    webProc.kill("SIGTERM");
    process.exit(0);
}

process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);

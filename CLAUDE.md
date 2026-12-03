# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

A task manager exposed as an MCP server. Postgres (via Drizzle ORM) stores tasks, FastMCP (`@prefecthq/fastmcp-ts`) serves four tools over HTTP, and two separate consumers call those tools: a plain MCP client and a LangChain agent. ESM project (`"type": "module"`), so relative imports use the `.js` extension (e.g. `./services/task.js`).

## Commands

```bash
npm run db:up          # start Postgres 17 (docker compose); host port is 5434, not 5432
npm run db:migrate     # apply drizzle/ migrations
npm run db:generate    # generate a migration after editing src/db/schema.ts
npm run db:studio      # Drizzle Studio

npm run app            # start BOTH MCP server (:3000) and 3D Web UI (:3001) together
npm run server         # start only the FastMCP HTTP server (:3000)
npm run web            # start only the 3D Web UI + API bridge (:3001)

npm run dev            # runs src/index.ts -> the MCP *client* (not the server)
npm run client         # runs src/client.ts
npm run langchain      # interactive LangChain Groq agent (needs GROQ_API_KEY)
npm run build          # tsc -> dist/
```

There is no test or lint setup. `.env` needs `DATABASE_URL` (`postgresql://mcp:mcp@localhost:5434/mcp` matches docker-compose) and, for the agent, `GROQ_API_KEY`.

## Architecture

- `src/server.ts` — FastMCP server `task-manager`; registers `create-task`, `get-tasks`, `get-task`, `update-task`, `delete-task` with zod schemas using `TaskStatus`/`TaskPriority` from `src/db/schema.ts`, plus `/health` and `/` custom routes.
- `src/services/task.ts` → `src/db/database.ts` / `src/db/schema.ts` — Drizzle + `postgres` driver; `database.ts` throws if `DATABASE_URL` is unset. `schema.ts` exports `TaskStatus` / `TaskPriority` pg enums, which `server.ts`, `web.ts`, and `client.ts` reuse. Migrations in `drizzle/` are generated; don't hand-edit them or `drizzle/meta`.
- `src/client.ts` — connects at import time (top-level `await createMcpClient()`, defaulting to `MCP_SERVER_URL` or `http://localhost:3000/mcp`) and exports helper functions. `src/index.ts` picks which helper to call in `main`.
- `src/agent.ts` & `src/langchain.ts` — shared `createTaskAgent` using `@langchain/mcp-adapters` (`MCPAdapter`) + `createAgent` with `ChatGroq` (`@langchain/groq`, default `openai/gpt-oss-120b`) and a `MemorySaver` checkpointer. `closeObjectSchemas` mutates each MCP tool's JSON schema to set `additionalProperties: false` for strict tool-calling schema compatibility; keep that step if tool schemas change.
- `src/web.ts` + `public/` — 3D responsive Three.js Web UI (`http://localhost:3001`) + REST bridge (`/api/tasks`, `/api/chat`, `/api/status`) talking to the MCP server and shared Groq agent.
- `src/dev-all.ts` — runs both the FastMCP HTTP server (`:3000`) and 3D Web UI (`:3001`) together (`npm run app`).
- `.mcp.json` registers the running server as `my_local_mcp` (http, `localhost:3000/mcp`) so Claude Code itself can call the task tools; the server must be started manually first.

## Conventions

- Communicate in English only; code comments and docs in English (from the former `.cursor/rules` project rule).

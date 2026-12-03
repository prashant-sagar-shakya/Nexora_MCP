# Nexora — 3D Autonomous AI & MCP Workspace

**Nexora** is a production-ready, cost-optimized **Model Context Protocol (MCP)** autonomous task platform with an interactive **Three.js 3D workspace**, **multi-tier AI failover (Groq → Gemini → Local Ollama `qwen3.5:2b-q4_K_M`)**, **AI image generation**, **SVG rendering**, **multi-file web builds with ZIP downloads**, **single-concurrency priority queue (`high > medium > low`)**, **real-time SSE progress + monotonic countdown ETA**, and **PostgreSQL-persisted chat history CRUD**.

---

## Key Features

- **3D Interactive Workspace (`public/`)**: Responsive Three.js 3D task universe with `Nexora` branding (`public/logo.png`, `public/favicon.ico`), status orbits (`Todo`, `Running`, `Completed`), priority-shaped glowing crystals, and mobile bottom navigation.
- **3-Tier Automatic AI Failover (`src/llm/provider.ts`, `src/executor.ts`, `src/agent.ts`)**:
  1. **Tier 1 — Groq**: `qwen/qwen3.8-27b` (fast/low-cost chat routing) and `openai/gpt-oss-120b` (complex builds).
  2. **Tier 2 — Google Gemini**: Automatically activates `gemini-2.5-flash` (`GOOGLE_API_KEY`) when Groq hits rate/token limits.
  3. **Tier 3 — Local Ollama (`qwen3.5:2b-q4_K_M`)**: Offline fallback if both Groq and Gemini are unavailable or rate-limited.
- **Autonomous Task Execution & Live ETA (`src/executor.ts`)**: Click **Start** on any `todo` task and watch real-time Server-Sent Events (`/api/events`) stream progress (`0% → 100%`) alongside a live **`ETA MM:SS`** countdown until `completed`.
- **Multi-File Web Builds + Smart Download (`src/web.ts`)**:
  - Interactive app tasks (games, calculators, dashboards, etc.) generate modular `index.html`, `styles.css` (Tailwind CSS + `@keyframes` animations), and `app.js` files that run live inside a sandboxed preview iframe.
  - **Files & Code Explorer** lets you inspect every generated file with syntax highlighting.
  - **Smart Download (`/api/tasks/:id/download`)**: Downloads a single file directly when there is 1 artifact, or automatically bundles multiple build files into a `.zip` archive via `jszip`.
- **AI Image Generation (`gemini-2.5-flash-image`)**: Generate images from either the task runner or **Nexora AI** chat (`generate-image` MCP tool). Results render inline in chat and inside the dynamic result dialog with **Open Tab** and **PNG Download**.
- **Nexora AI Chat with React Markdown, Code Highlighting & Flowcharts (`ui/chat-markdown.tsx`)**:
  - Powered by `react-markdown`, `remark-gfm`, `rehype-highlight` (`highlight.js`), and `mermaid`.
  - Automatically renders GFM tables, syntax-highlighted code blocks with copy buttons, and interactive **dark-mode Mermaid flowcharts** with **Fullscreen Expand + Zoom (`+`/`−`/`Reset`) + SVG Download**.
  - **Persistent PostgreSQL Chat CRUD**: Save, load, rename, and delete chat sessions (`chat_sessions`), plus edit and delete individual messages (`chat_messages`).
- **Cost Optimization (`src/cache/redis.ts`)**: Hybrid **Redis L2 (`ioredis`) + In-Memory L1 LRU** cache with single-flight stampede protection, 7-day LLM deliverable caching, version-keyed read-only chat caching, and live telemetry.

---

## Prerequisites

- **Node.js 20+** and **npm**
- **Docker & Docker Compose** (for PostgreSQL 17 and Redis 7)
- **API Keys / Local Models**:
  - `GROQ_API_KEY` (Tier 1)
  - `GOOGLE_API_KEY` (Tier 2 fallback + Gemini image generation)
  - Optional local **Ollama** with `qwen3.5:2b-q4_K_M` (Tier 3 offline fallback)

---

## 1. Local Development Setup

### Step 1 — Environment Variables

Copy `.env.example` to `.env` (gitignored):

```bash
cp .env.example .env
```

Configure `.env`:

```env
DATABASE_URL="postgresql://mcp:mcp@localhost:5434/mcp"
REDIS_URL="redis://localhost:6379"

GROQ_API_KEY="gsk_your_groq_key"
GROQ_MODEL="openai/gpt-oss-120b"
GROQ_FAST_MODEL="qwen/qwen3.8-27b"

GOOGLE_API_KEY="your_google_gemini_key"
GEMINI_MODEL="gemini-2.5-flash"
GEMINI_IMAGE_MODEL="gemini-2.5-flash-image"

OLLAMA_BASE_URL="http://127.0.0.1:11434"
OLLAMA_MODEL="qwen3.5:2b-q4_K_M"

MCP_SERVER_URL="http://localhost:3000/mcp"
WEB_PORT="3001"
```

### Step 2 — Install Dependencies

```bash
npm install
```

### Step 3 — Start PostgreSQL & Redis

```bash
npm run db:up
docker compose ps
```

*(Stop later with `npm run db:down`, preserving data volumes.)*

### Step 4 — Apply Database Migrations

```bash
npm run db:migrate
```

Migrations in `drizzle/`:
1. `0000_init_notes.sql` — initial `notes` table.
2. `0001_tasks.sql` — replaces `notes` with `tasks`, `task_status`, and `task_priority`.
3. `0002_chunky_scream.sql` — adds execution progress and result storage columns.
4. `0003_careless_tempest.sql` — adds indexes on `status`, `priority`, and `created_at`.
5. `0004_handy_giant_man.sql` — adds `started_at`, `eta_at`, `result_files` (`jsonb`), `chat_sessions`, and `chat_messages`.

### Step 5 — Run Nexora Locally (One Command)

```bash
npm run app
```

- **Nexora 3D Web UI**: `http://localhost:3001` (health check: `/healthz`)
- **Nexora MCP Server**: `http://127.0.0.1:3000/mcp` (health check: `/health`)

Or run components individually:
```bash
npm run server     # FastMCP HTTP server on 127.0.0.1:3000
npm run web        # Nexora 3D UI + REST/SSE bridge on 0.0.0.0:3001
npm run langchain  # Interactive CLI agent
npm run dev        # Plain MCP client (src/index.ts)
```

---

## 2. Production Deployment

### Option A — Docker Compose Production Stack (`docker-compose.prod.yml`)

1. Set production environment variables (`POSTGRES_PASSWORD`, `GROQ_API_KEY`, `GOOGLE_API_KEY`, `MCP_API_KEY`, `APP_ACCESS_KEY`, `CORS_ORIGINS`).
2. Build and launch PostgreSQL, Redis, and the multi-stage `Dockerfile`:

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

3. Apply migrations against the production database:

```bash
npm run db:migrate
```

4. Verify health checks:
   - `GET http://<host>:3000/health`
   - `GET http://<host>:3001/healthz`

### Option B — Build & Run Directly with Node.js

```bash
npm run check      # Type-check src + drizzle config and bundle UI
npm run build      # Compile src/ -> dist/ and bundle public/vendor/
npm run start:all  # Run node dist/server.js + node dist/web.js
```

### Security & Production Hardening

- **MCP Bearer Auth (`MCP_API_KEY`)**: Constant-time `timingSafeEqual` verification on `/mcp`, automatically forwarded by `src/client.ts`, `src/agent.ts`, and `src/web.ts`.
- **Web API Lock (`APP_ACCESS_KEY`)**: Optional Bearer / `x-api-key` enforcement on `/api/*`.
- **Rate Limiting & Payload Caps**:
  - `/api/*`: `WEB_RATE_LIMIT` (`120/min` per IP); `/api/chat` & `/api/tasks/:id/start`: `LLM_RATE_LIMIT` (`20/min` per IP).
  - FastMCP `RateLimitingMiddleware` (`MCP_RATE_LIMIT`, `120/min`) + `ErrorNormalizationMiddleware`.
  - `1 MB` JSON body cap (`413 Payload Too Large`) and `60s` request timeout.
- **Security Headers & CORS**: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy`, and configurable `CORS_ORIGINS` / `ALLOWED_HOSTS` / `ALLOWED_ORIGINS`.
- **Database Pool & SSL**: Configurable `PG_POOL_MAX`, `PG_IDLE_TIMEOUT`, `PG_CONNECT_TIMEOUT`, and automatic TLS via `DATABASE_SSL=true` or `?sslmode=require`.

For AWS deployment guides (ultra-low-cost `$0–$8/mo` Lightsail/ARM64 EC2 + Neon + Upstash vs ECS Fargate + ALB + RDS), see [`docs/PROJECT_AND_AWS_GUIDE.md`](docs/PROJECT_AND_AWS_GUIDE.md).

---

## 3. Registered MCP Tools (`src/server.ts`)

| Tool | Description |
| --- | --- |
| `create-task` | Create a task (`title`, `description`, `status`, `priority`) |
| `get-tasks` | List all tasks (compact metadata, cached) |
| `get-task` | Fetch a single task by UUID `id` |
| `start-task` | Execute a task autonomously (`todo` → `in_progress` → `completed`) |
| `generate-image` | Generate an AI image via Gemini and save it as a completed task |
| `update-task` | Update a task by UUID `id` |
| `delete-task` | Delete a task by UUID `id` |

---

## 4. Environment Variables Reference

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | *(required)* | PostgreSQL connection string |
| `DATABASE_SSL` | `false` | Force TLS for PostgreSQL |
| `PG_POOL_MAX` | `10` | Maximum PostgreSQL pool size |
| `REDIS_URL` | `redis://localhost:6379` | Redis URL (falls back to L1 LRU if offline) |
| `GROQ_API_KEY` | *(optional if using Gemini/Ollama)* | Groq API key (Tier 1) |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Pro-tier model for complex builds |
| `GROQ_FAST_MODEL` | `qwen/qwen3.8-27b` | Fast-tier model for chat routing |
| `GOOGLE_API_KEY` | *(optional Tier 2 + images)* | Google Gemini key for failover & image generation |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini text/tool fallback model |
| `GEMINI_IMAGE_MODEL` | `gemini-2.5-flash-image` | Gemini image generation model |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Local Ollama server URL (Tier 3) |
| `OLLAMA_MODEL` | `qwen3.5:2b-q4_K_M` | Local Ollama fallback model |
| `GROQ_COOLDOWN_MS` | `60000` | Cooldown window after a Groq rate-limit error |
| `MCP_SERVER_URL` | `http://localhost:3000/mcp` | MCP endpoint URL |
| `MCP_HOST` | `127.0.0.1` (`0.0.0.0` in prod) | MCP server bind host |
| `MCP_PORT` | `3000` | MCP server bind port |
| `MCP_API_KEY` | *(unset)* | Optional Bearer token for `/mcp` |
| `APP_ACCESS_KEY` | *(unset)* | Optional Bearer / `x-api-key` for `/api/*` |
| `WEB_HOST` | `0.0.0.0` | Nexora web UI bind host |
| `WEB_PORT` | `3001` | Nexora web UI bind port |
| `CORS_ORIGINS` | `*` | Allowed CORS origins (comma-separated in prod) |

---

## 5. Scripts

| Script | Command | Description |
| --- | --- | --- |
| `npm run app` | `tsx src/dev-all.ts` | Start Nexora MCP server (`:3000`) + 3D UI (`:3001`) |
| `npm run server` | `tsx src/server.ts` | Start the FastMCP HTTP server |
| `npm run web` | `tsx src/web.ts` | Start the Nexora 3D Web UI + API/SSE server |
| `npm run check` | `tsc --noEmit && ...` | Type-check TypeScript + bundle React UI |
| `npm run build` | `tsc && node scripts/build-ui.mjs` | Build production `dist/` and `public/vendor/` |
| `npm run build:ui` | `node scripts/build-ui.mjs` | Bundle React Markdown + Mermaid + highlight.js UI |
| `npm run start:all` | `node dist/start-all.js` | Run compiled MCP server + 3D UI in production |
| `npm run start:server` | `node dist/server.js` | Run compiled MCP server |
| `npm run start:web` | `node dist/web.js` | Run compiled Nexora Web UI |
| `npm start` | `node dist/index.js` | Run compiled plain MCP client |
| `npm run dev` | `tsx src/index.ts` | Run plain MCP client in dev |
| `npm run client` | `tsx src/client.ts` | Run MCP client helpers directly |
| `npm run langchain` | `tsx src/langchain.ts` | Run interactive CLI agent |
| `npm run db:up` | `docker compose up -d` | Start Postgres 17 + Redis 7 in Docker |
| `npm run db:down` | `docker compose down` | Stop Docker containers |
| `npm run db:generate` | `drizzle-kit generate` | Generate Drizzle SQL migration |
| `npm run db:migrate` | `drizzle-kit migrate` | Apply Drizzle migrations |
| `npm run db:studio` | `drizzle-kit studio` | Open Drizzle Studio |

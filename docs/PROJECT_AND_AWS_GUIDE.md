# MCP Task Server — Complete Project Analysis, Setup & AWS Deployment Guide

This document explains everything inside the `mcp_server` project: required tools and environment variables, how each library and file works together, and step-by-step instructions for deploying the MCP server to AWS.

---

## 1. Project Overview

**`mcp_server`** is an ESM TypeScript (`"type": "module"`) Task Manager exposed as a **Model Context Protocol (MCP)** server over HTTP.

- **MCP Server (`src/server.ts`)**: Exposes 4 task-management tools (`create-task`, `get-tasks`, `update-task`, `delete-task`) via `@prefecthq/fastmcp-ts`.
- **Database (`src/db/`, `drizzle/`)**: Uses **PostgreSQL 17** with **Drizzle ORM** and `postgres` (`postgres.js`) to persist tasks.
- **Consumers**:
  1. **Direct MCP Client (`src/client.ts` + `src/index.ts`)**: Programmatically connects to the MCP server and calls tools.
  2. **LangChain AI Agent (`src/langchain.ts` & `src/agent.ts`)**: Interactive terminal chatbot + web chat endpoint powered by Groq (`ChatGroq`, default `openai/gpt-oss-120b`) and LangGraph (`MemorySaver`) that discovers and invokes the MCP tools via `@langchain/mcp-adapters`.
  3. **AI IDE / CLI Integration (`.mcp.json`)**: Registers the local server (`my_local_mcp`) at `http://localhost:3000/mcp` for MCP-compatible tools such as Claude Code.

---

## 2. Kya-Kya Chahiye? (Prerequisites, Packages & Environment Variables)

### 2.1 System Prerequisites

| Requirement | Purpose | Notes |
| --- | --- | --- |
| **Node.js 20+** & **npm** | Runtime & package manager | Required by `README.md` and modern ESM/TS dependencies |
| **Docker & Docker Compose** | Local PostgreSQL 17 database | Used by `docker-compose.yml` (`postgres:17-alpine`) |
| **Groq API Key** | LLM inference for LangChain agent | Only needed when running `npm run langchain` (`src/langchain.ts`) |

> **Note:** Remember to run `npm install`, start Postgres (`npm run db:up`), apply migrations (`npm run db:migrate`), and fill in `GROQ_API_KEY` inside `.env` before starting the LangChain agent.

### 2.2 Environment Variables (`.env`)

Copy `.env.example` to `.env` (`.env` is already listed in `.gitignore`):

```env
DATABASE_URL="postgresql://mcp:mcp@localhost:5434/mcp"
GROQ_API_KEY="gsk_your-groq-api-key-here"
```

#### Variable Breakdown

1. **`DATABASE_URL`** *(Always Required)*
   - **Used by**:
     - `src/db/database.ts` (loaded via `import "dotenv/config"`; throws an error if missing)
     - `drizzle.config.ts` (loaded via `import "dotenv/config"`; throws an error if missing)
   - **Local Docker value**: `postgresql://mcp:mcp@localhost:5434/mcp`
   - **Why port `5434`?** `docker-compose.yml` maps host port `5434` to container port `5432` (`"5434:5432"`) to avoid clashing with any Postgres already installed locally on `5432`.
   - **Credentials in `docker-compose.yml`**:
     - `POSTGRES_USER`: `mcp`
     - `POSTGRES_PASSWORD`: `mcp`
     - `POSTGRES_DB`: `mcp`
     - Persistent Docker volume: `mcp_pg_data`

2. **`GROQ_API_KEY`** *(Required only for `src/langchain.ts`)*
   - **Used by**: `@langchain/groq` (`ChatGroq` in `src/langchain.ts` checks `process.env.GROQ_API_KEY` and throws if missing).
   - **Optional `GROQ_MODEL`**: Defaults to `"openai/gpt-oss-120b"`, overridable via `GROQ_MODEL` in `.env`.
   - Not needed if you only run the MCP server (`src/server.ts`) and the plain MCP client (`src/index.ts` / `src/client.ts`).

### 2.3 Installed Packages (`package.json`) — What & Why

#### Runtime Dependencies
| Package | Version | Role in Project |
| --- | --- | --- |
| `@prefecthq/fastmcp-ts` | `^1.9.1` | Provides `FastMCP` server (`@prefecthq/fastmcp-ts/server`), `Client` (`@prefecthq/fastmcp-ts/client`), and the `fastmcp` CLI runner |
| `zod` | `^4.6.7` | Defines and validates MCP tool input schemas in `src/server.ts` |
| `drizzle-orm` | `^0.45.4` | Type-safe SQL ORM and query builder (`src/db/schema.ts`, `src/db/database.ts`, `src/services/task.ts`) |
| `postgres` | `^4.1.1` | Fast PostgreSQL client (`postgres.js`) passed into Drizzle |
| `dotenv` | `^18.0.10` | Loads `.env` variables into `process.env` |
| `langchain` | `^1.6.4` | High-level `createAgent` API and `HumanMessage` (`src/langchain.ts`) |
| `@langchain/core` | `^1.3.7` | Core LangChain abstractions |
| `@langchain/langgraph` | `^1.7.3` | Provides `MemorySaver` checkpointer for multi-turn agent memory |
| `@langchain/mcp-adapters` | `^2.0.2` | `MCPAdapter` converts remote MCP tools into LangChain-compatible tools |
| `@langchain/groq` | `^1.3.2` | Groq model integration (`ChatGroq`, default `openai/gpt-oss-120b`) used by `createAgent` |

#### Dev Dependencies
| Package | Version | Role in Project |
| --- | --- | --- |
| `typescript` | `^7.0.2` | Compiles `src/` into `dist/` (`tsconfig.json`) |
| `tsx` | `^4.23.15` | Executes `.ts` files directly without a manual build step |
| `drizzle-kit` | `^0.31.11` | Generates SQL migrations (`db:generate`), applies them (`db:migrate`), and opens Drizzle Studio (`db:studio`) |
| `@types/node` | `^26.6.6` | Node.js TypeScript type definitions |

---

## 3. Architecture & How Everything Works

```mermaid
flowchart LR
    subgraph Consumers
        C1["Plain Client<br/>src/index.ts + src/client.ts"]
        C2["LangChain Agent<br/>src/langchain.ts (ChatGroq)"]
        C3["IDE / Claude Code<br/>.mcp.json"]
    end

    subgraph Server["MCP Server (Port 3000)"]
        FMCP["FastMCP Server<br/>src/server.ts (/mcp)"]
        SVC["Task Service<br/>src/services/task.ts"]
    end

    subgraph Database["PostgreSQL 17 (Port 5434)"]
        DB["Drizzle ORM + postgres.js<br/>src/db/database.ts + schema.ts"]
        TBL[("tasks table<br/>task_status & task_priority enums")]
    end

    C1 -->|"HTTP Streamable MCP<br/>http://localhost:3000/mcp"| FMCP
    C2 -->|"MCPAdapter HTTP<br/>http://127.0.0.1:3000/mcp"| FMCP
    C3 -->|"HTTP MCP<br/>http://localhost:3000/mcp"| FMCP
    FMCP --> SVC
    SVC --> DB
    DB --> TBL
```

### 3.1 File-by-File Deep Dive

#### 1. Database Schema & Connection (`src/db/schema.ts`, `src/db/database.ts`, `drizzle/`)
- **`src/db/schema.ts`**:
  - Defines two PostgreSQL enums:
    - `TaskStatus` (`task_status`): `"todo" | "in_progress" | "completed"`
    - `TaskPriority` (`task_priority`): `"low" | "medium" | "high"`
  - Defines the `tasks` table:
    - `id`: `uuid`, primary key, `defaultRandom()` (`gen_random_uuid()` in SQL)
    - `title`: `text`, `notNull`
    - `description`: `text`, `notNull`
    - `status`: `task_status`, `notNull`, default `"todo"`
    - `priority`: `task_priority`, `notNull`, default `"medium"`
    - `createdAt` (`created_at`): `timestamptz`, `notNull`, default `now()`
    - `updatedAt` (`updated_at`): `timestamptz`, `notNull`, default `now()`, plus Drizzle `$onUpdate(() => new Date())`
- **`drizzle/` Migrations**:
  - `0000_init_notes.sql`: Initial migration that created a `notes` table.
  - `0001_tasks.sql`: Dropped `notes`, created `task_priority` and `task_status` enums, and created the `tasks` table.
  - `drizzle.config.ts`: Points Drizzle Kit to `schema: "./src/db/schema.ts"` and outputs migrations to `./drizzle`.
- **`src/db/database.ts`**:
  - Imports `dotenv/config`, validates `process.env.DATABASE_URL`, initializes `postgres(connectionString)`, and exports `db = drizzle(client, { schema })`.

#### 2. Business / Data Access Layer (`src/services/task.ts`)
Encapsulates all Drizzle database operations:
- `createTask(task)` — Inserts into `tasks` and returns the inserted row array (`.returning()`).
- `getAllTasks()` — Fetches all rows via `db.query.tasks.findMany()`.
- `getTaskById(id)` — Fetches a single row via `db.query.tasks.findFirst(...)` *(defined in `task.ts`, currently not registered as an MCP tool in `server.ts`)*.
- `updateTaskDetails(id, task)` — Updates `title`, `description`, `status`, `priority` where `tasks.id = id` and returns the updated row.
- `deleteTask(id)` — Deletes where `tasks.id = id` and returns the deleted row.

#### 3. MCP Server (`src/server.ts`)
Creates `new FastMCP({ name: "task-manager", version: "1.0.0" })` and registers 4 tools:

| Tool Name | Input Schema (Zod) | Service Called | Return Shape |
| --- | --- | --- | --- |
| `create-task` | `title`, `description`, `status`, `priority` | `createTask(...)` | `{ message, task }` |
| `get-tasks` | *(none)* | `getAllTasks()` | `{ message, tasks }` |
| `update-task` | `id`, `title`, `description`, `status`, `priority` | `updateTaskDetails(...)` | `{ message, task }` |
| `delete-task` | `id` | `deleteTask(id)` | `{ message, task }` |

At the bottom of `src/server.ts`, `await mcp.run()` starts the server. When launched with:
```bash
npx fastmcp run src/server.ts --transport http --port 3000
```
FastMCP exposes the HTTP MCP endpoint at `/mcp` (`http://127.0.0.1:3000/mcp`).

> **Important Code Note:** `npm run dev` and `npm start` in `package.json` run `src/index.ts` / `dist/index.js` (the **client**), **not** `src/server.ts` (the **server**). The server must be started separately.

#### 4. Plain MCP Client (`src/client.ts` & `src/index.ts`)
- **`src/client.ts`** connects **immediately at import time** via top-level `await`:
  ```ts
  export const client = await Client.connect("http://localhost:3000/mcp");
  ```
  It exports helper functions (`createTaskUsingMCP`, `updateTaskDetailsUsingMCP`, `getAllTasksUsingMCP`, `getToolsFromMCPServer`).
- **`src/index.ts`** imports those helpers, executes `getAllTasksUsingMCP()`, and closes the client with `await client.close()`. (Other helper calls are commented out for manual testing.)

#### 5. LangChain Agent (`src/langchain.ts`)
How the AI agent works step-by-step:
1. Connects to `http://127.0.0.1:3000/mcp` using `MCPAdapter` (`transport: "http"`).
2. Calls `await adapter.listTools()` to dynamically fetch the 4 MCP tool definitions from the running server.
3. **Why `closeObjectSchemas` exists**: Strict OpenAI-compatible function-calling validators reject tool JSON schemas unless every object schema explicitly has `additionalProperties: false` (and `properties` defined). `closeObjectSchemas` recursively walks every tool's `schema` and sets `record.properties ??= {}` and `record.additionalProperties = false`.
4. Creates the agent using `new ChatGroq({ model: process.env.GROQ_MODEL ?? "openai/gpt-oss-120b", temperature: 0 })` passed into `createAgent({ model, tools, systemPrompt: "you are a helpful task management assistant", checkpointer: new MemorySaver() })`.
   - `MemorySaver` stores conversation history in RAM keyed by `thread_id: randomUUID()` so follow-up turns in the same session remember prior context.
5. Starts a `readline/promises` terminal loop starting with `"can you please help me"` and continuing until the user enters `q`.
6. Cleans up `prompt.close()` and `await adapter.close()` inside `finally`.

#### 6. TypeScript & ESM Configuration
- **`package.json`** sets `"type": "module"`.
- **`tsconfig.json`** uses `"module": "Node16"` and `"moduleResolution": "Node16"`, which is why relative TypeScript imports use `.js` extensions (e.g., `./services/task.js`).
- **`tsconfig.drizzle.json`** covers `drizzle.config.ts` with `"noEmit": true`.

---

## 4. Local Setup & Run Commands (Step-by-Step)

```bash
# 1. Install dependencies
npm install

# 2. Create .env from example and add DATABASE_URL (and GROQ_API_KEY if using langchain)
cp .env.example .env

# 3. Start PostgreSQL 17 in Docker
npm run db:up

# 4. Run Drizzle migrations to create the tasks table & enums
npm run db:migrate

# 5. Terminal 1: Start the MCP Server on port 3000
npx fastmcp run src/server.ts --transport http --port 3000

# 6a. Terminal 2: Test with the plain MCP client
npm run dev

# 6b. OR Terminal 2: Chat with the LangChain agent (requires GROQ_API_KEY)
npm run langchain
```

Optional database UI:
```bash
npm run db:studio
```

---

## 5. Production Gaps to Fix Before Deploying to AWS

Before putting this repo on AWS, address these critical items found in the current code:

1. **No Authentication on `/mcp`**:
   - Right now, `src/server.ts` has no API key, Bearer token, or OAuth check. Anyone who can reach your AWS URL can read, create, modify, or delete all tasks in your database.
   - **Fix**: Add token/header verification middleware or place the server behind an authenticated gateway / VPN / private VPC.
2. **Host Binding (`127.0.0.1` vs `0.0.0.0`)**:
   - By default, HTTP servers binding to `127.0.0.1` cannot accept traffic from an AWS Load Balancer or container network.
   - **Fix**: Pass `--host 0.0.0.0 --port 3000` to `fastmcp run`, or update `src/server.ts` to call:
     ```ts
     await mcp.run({
       transport: "http",
       host: "0.0.0.0",
       port: Number(process.env.PORT ?? 3000),
     });
     ```
3. **Production Start Script**:
   - `npm start` currently runs `node dist/index.js` (the test client!).
   - **Fix**: Add `"start:server": "fastmcp run dist/server.js --transport http --host 0.0.0.0 --port 3000"` (or `node dist/server.js` if `mcp.run({ ... })` configures HTTP directly) so containers start the server, not the client.
4. **Hardcoded Client URLs**:
   - `src/client.ts` (`http://localhost:3000/mcp`) and `src/langchain.ts` (`http://127.0.0.1:3000/mcp`) hardcode local URLs.
   - **Fix**: Read `process.env.MCP_SERVER_URL ?? "http://localhost:3000/mcp"` so local clients or other services can point to your AWS HTTPS endpoint.
5. **RDS SSL Connection**:
   - Modern Amazon RDS PostgreSQL instances enforce SSL (`rds.force_ssl = 1`) by default.
   - **Fix**: Append `?sslmode=require` (or configure `ssl: "require"` / RDS CA bundle in `postgres(connectionString, { ssl: ... })` inside `src/db/database.ts`).
6. **Health Check Behavior**:
   - Load balancers (ALB / App Runner) periodically probe the container. Verify whether your target group health check succeeds against `/mcp` or configure a dedicated health route / TCP health check so AWS does not mark the container unhealthy and restart it.
7. **Schema & Error Handling Hardening**:
   - `status` and `priority` enums are duplicated between `src/db/schema.ts` and `src/server.ts` — keep them in sync, or import `TaskStatus.enumValues` / `TaskPriority.enumValues` in `src/server.ts`.
   - `update-task` / `delete-task` pass `id` into a Postgres `uuid` column: an invalid UUID string will cause Postgres to throw an error unless validated with `z.string().uuid()` in `src/server.ts`.

---

## 6. How to Deploy on AWS

Because `src/server.ts` uses **FastMCP over HTTP** and maintains a long-lived `postgres.js` connection pool, a **container-based service (ECS Fargate or AWS App Runner)** or **EC2** is a much better fit than AWS Lambda.

### Recommended Architecture (Production): ECS Fargate + ALB + RDS PostgreSQL

```mermaid
flowchart TB
    Client["MCP Clients / LangChain Agent / IDE"] -->|"HTTPS :443 (ACM TLS)"| ALB["Application Load Balancer<br/>(Public Subnets)"]
    ALB -->|"HTTP :3000"| ECS["ECS Fargate Service<br/>Node.js + FastMCP Container<br/>(Private Subnets)"]
    ECS -->|"PostgreSQL :5432 (TLS)"| RDS[("Amazon RDS PostgreSQL 17<br/>(Private Subnets)")]
    SM["AWS Secrets Manager<br/>(DATABASE_URL, API Tokens)"] -.->|"Injected at startup"| ECS
    ECR["Amazon ECR<br/>(Docker Image)"] -.->|"Pulls image"| ECS
```

#### Step 1: Prepare a Production `Dockerfile`
Create a `Dockerfile` in the project root (after updating `src/server.ts` or start script to bind `0.0.0.0:3000`):

```dockerfile
FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY drizzle ./drizzle
COPY drizzle.config.ts ./
EXPOSE 3000
CMD ["npx", "fastmcp", "run", "dist/server.js", "--transport", "http", "--host", "0.0.0.0", "--port", "3000"]
```

> **Note:** Including `drizzle/` and `drizzle.config.ts` (or keeping `drizzle-kit` available in a migration task) lets you run migrations inside AWS against RDS without exposing RDS to the public internet.

#### Step 2: Provision Amazon RDS (PostgreSQL 17)
1. Go to **AWS RDS → Create database**.
2. Choose **PostgreSQL** (Engine version 17.x).
3. Put it in your VPC **private subnets** (`Public access: No`).
4. Set Master username (e.g., `mcp_admin`) and database name (`mcp`).
5. Create a Security Group `rds-mcp-sg` allowing inbound **TCP 5432** *only* from the ECS Fargate task Security Group (`ecs-mcp-sg`).
6. Save your connection string in **AWS Secrets Manager**:
   ```text
   postgresql://mcp_admin:<PASSWORD>@<RDS_ENDPOINT>:5432/mcp?sslmode=require
   ```

#### Step 3: Push Docker Image to Amazon ECR
```bash
# Authenticate Docker to ECR
aws ecr get-login-password --region <AWS_REGION> | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.<AWS_REGION>.amazonaws.com

# Create repo (once)
aws ecr create-repository --repository-name mcp-task-server --region <AWS_REGION>

# Build, tag, and push
docker build -t mcp-task-server .
docker tag mcp-task-server:latest <ACCOUNT_ID>.dkr.ecr.<AWS_REGION>.amazonaws.com/mcp-task-server:latest
docker push <ACCOUNT_ID>.dkr.ecr.<AWS_REGION>.amazonaws.com/mcp-task-server:latest
```

#### Step 4: Run Database Migrations Against RDS
Because RDS is in a private subnet, run Drizzle migrations from inside the VPC (e.g., as a one-off ECS Task overriding the command to `npx drizzle-kit migrate`, or via an EC2 bastion/SSM session):
- With `drizzle-kit` installed in the migration image/task and `DATABASE_URL` injected from Secrets Manager:
  ```bash
  npx drizzle-kit migrate
  ```

#### Step 5: Deploy on ECS Fargate + ALB
1. **ALB & Target Group**:
   - Create an **Application Load Balancer** in public subnets with an **HTTPS (443)** listener using an **AWS Certificate Manager (ACM)** certificate for your domain (e.g., `mcp.yourdomain.com`).
   - Create a Target Group (`target-type: ip`, protocol `HTTP`, port `3000`) and configure the health check (adjust expected matcher status codes or add a `/health` endpoint).
2. **ECS Cluster & Task Definition**:
   - Create a Fargate Task Definition using the ECR image, port mapping `3000/tcp`.
   - Inject `DATABASE_URL` from **Secrets Manager** under `secrets` in the container definition.
   - Attach an `ecsTaskExecutionRole` with permission to pull from ECR, write CloudWatch Logs, and read the Secrets Manager secret.
3. **ECS Service**:
   - Launch the Fargate Service in private subnets (with NAT Gateway or VPC Endpoints for ECR/Secrets Manager/CloudWatch) attached to the ALB Target Group.
   - Security Group `ecs-mcp-sg`: allow inbound **TCP 3000** only from the ALB Security Group.

#### Step 6: Connect Clients to AWS
- **`.mcp.json`**:
  ```json
  {
    "mcpServers": {
      "aws_mcp": {
        "type": "http",
        "url": "https://mcp.yourdomain.com/mcp"
      }
    }
  }
  ```
- **`src/client.ts` & `src/langchain.ts`**: Point them to `process.env.MCP_SERVER_URL` (set to `https://mcp.yourdomain.com/mcp`). Note that if you run `src/langchain.ts` on your local machine or another server, it still needs `GROQ_API_KEY` in its own environment.

---

### Alternative AWS Deployment Options

| Option | Best For | Pros | Cons |
| --- | --- | --- | --- |
| **AWS App Runner + RDS** | Fastest managed container deployment | Auto HTTPS, auto-scaling, no ALB/ECS boilerplate | Needs App Runner VPC Connector to reach private RDS |
| **Single EC2 + Nginx/Caddy + RDS (or local Docker Postgres)** | Lowest cost / dev & testing | Simple setup (`git clone`, `npm ci`, `pm2` or Docker Compose), easy SSH/SSM access | Manual OS patching, single point of failure, manual scaling |
| **ECS Fargate + ALB + RDS** *(Recommended)* | Production workloads | Fully managed containers, zero server patching, multi-AZ resilience | Slightly more initial IAM/VPC/ALB setup |

#### Quick EC2 Deployment Checklist (Simplest Budget Setup)
If you want to run everything cheaply on a single **Ubuntu EC2 (`t3.small` or `t3.micro`)**:
1. Launch EC2 in a VPC; open Security Group ports `22` (your IP only, or use AWS SSM instead), `80`, and `443`. Keep `5432`/`5434` closed to the internet.
2. Install Node.js 20+, Docker, Docker Compose, and Caddy (or Nginx + Certbot).
3. Clone your repo, create `.env` (`DATABASE_URL` pointing to RDS or local Docker Postgres), run `npm ci`, `npm run db:migrate`, and `npm run build`.
4. Run the server in the background using **PM2** or **systemd**:
   ```bash
   npx fastmcp run dist/server.js --transport http --host 127.0.0.1 --port 3000
   ```
5. Put **Caddy** in front for automatic HTTPS:
   ```caddyfile
   mcp.yourdomain.com {
       reverse_proxy localhost:3000
   }
   ```
   (Remember to add auth headers/middleware before exposing `mcp.yourdomain.com` publicly!)

---

## 7. Pro-Level Cost Optimization (Redis + Smart LLM Tiering + Zero-Waste AWS)

### 7.1 Application-Level Cost Optimizations (`src/cache/redis.ts`, `src/executor.ts`, `src/agent.ts`)

1. **Hybrid L1 + L2 Redis Cache (`ioredis`)**:
   - **L1 In-Memory LRU** (4s hot TTL, max 300 entries) absorbs bursty reads in microseconds.
   - **L2 Redis** (`REDIS_URL`, `redis:7-alpine` with `--maxmemory 64mb --maxmemory-policy allkeys-lru`) caches:
     - `tasks:all` (`60s` TTL) & `tasks:id:<id>` (`120s` TTL) — immediately invalidated + `tasks:version` incremented on any mutation.
     - **Single-flight stampede protection (`getOrSet`)**: concurrent callers share one DB/LLM call instead of duplicating work.
     - **Zero idle DB polling**: SSE sync checks `tasks:version` in Redis/L1 instead of hitting Postgres every second.
     - **Automatic Graceful Fallback**: if Redis is unreachable, the app switches seamlessly to L1 LRU without errors.
2. **7-Day LLM Deliverable Cache (`llm:deliverable:<sha256>`)**:
   - Identical task descriptions reuse the previously generated app/report from Redis with **$0 LLM cost**.
3. **Read-Only Chat Query Cache (`llm:chat:v<version>:<sha256>`)**:
   - Read-only queries (`"List tasks"`, `"Summary"`) are cached per `tasks:version` so repeated clicks cost **0 tokens** while auto-invalidating the moment any task changes.
4. **Smart Model Tiering + Token Caps**:
   - **Fast / Cheap (`GROQ_FAST_MODEL=openai/gpt-oss-20b`, `maxTokens: 1024–1600`)**: used for chat tool-routing and lightweight/text tasks.
   - **Pro (`GROQ_MODEL=openai/gpt-oss-120b`, `maxTokens: 4096`)**: reserved only for interactive HTML apps, games, high-priority, or complex tasks.

### 7.2 Minimal-Cost Cloud Deployment (Avoiding Hidden AWS Bills)

To keep hosting near **$0–$10/month** instead of **$60+/month**:

| Component | Expensive AWS Default | Cost-Optimized Pro Alternative | Est. Monthly Cost |
| --- | --- | --- | --- |
| **Compute** | ECS Fargate + ALB + NAT Gateway (~$45+/mo) | **Single `t4g.small` (ARM64 Graviton) EC2** or **AWS Lightsail (\$5–\$7/mo)** with Docker Compose + Caddy HTTPS | **$5 – $8/mo** *(or \$0 on Free Tier)* |
| **PostgreSQL** | Amazon RDS Multi-AZ (~$30+/mo) | **Neon / Supabase Free Tier** or co-located Postgres container on Lightsail/EC2 with EBS snapshots | **$0 – $0** |
| **Redis** | Amazon ElastiCache (~$12+/mo) | **Upstash Redis Free Tier** (TLS `rediss://...`) or co-located `redis:7-alpine` (`64MB` cap) | **$0** |
| **HTTPS / Proxy** | AWS ALB (~$18+/mo) | **Caddy** reverse proxy (automatic Let's Encrypt TLS) on the same EC2/Lightsail node | **$0** |

> **Biggest AWS Bill Trap to Avoid:** Never place an ECS Fargate task in a private subnet behind a **NAT Gateway** on a budget project — a single NAT Gateway costs ~\$32/mo + data processing fees even with zero traffic. Use **Lightsail**, a single **ARM64 (`t4g`) EC2 with Caddy**, or **AWS App Runner** with serverless external Postgres (Neon) + Upstash Redis!

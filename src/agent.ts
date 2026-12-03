import "dotenv/config";
import { MemorySaver } from "@langchain/langgraph";
import { MCPAdapter } from "@langchain/mcp-adapters";
import { AIMessage, HumanMessage, createAgent } from "langchain";
import { cache, hashCacheKey } from "./cache/redis.js";
import {
    createGeminiModel,
    createGroqModel,
    createOllamaModel,
    GEMINI_MODEL,
    GROQ_FAST_MODEL,
    GROQ_PRO_MODEL,
    isGeminiCoolingDown,
    isGroqCoolingDown,
    isGroqFailoverError,
    markGeminiCooldown,
    markGroqCooldown,
    OLLAMA_MODEL,
} from "./llm/provider.js";
import { getChatSessionWithMessages } from "./services/chat.js";

export const DEFAULT_GROQ_MODEL = GROQ_PRO_MODEL;
export const DEFAULT_FAST_GROQ_MODEL = GROQ_FAST_MODEL;
export const MCP_AGENT_URL = process.env.MCP_SERVER_URL ?? "http://127.0.0.1:3000/mcp";

const READ_ONLY_QUERY_PATTERN =
    /^(list|show|get|summarize|summary|count|status|what|how many|display|check|view)\b/i;
const MUTATION_HINT_PATTERN = /\b(create|add|make|build|update|edit|change|delete|remove|start|run)\b/i;

export function closeObjectSchemas(schema: unknown): void {
    if (!schema || typeof schema !== "object") return;
    if (Array.isArray(schema)) {
        schema.forEach(closeObjectSchemas);
        return;
    }
    const record = schema as Record<string, unknown>;
    if (record.type === "object") {
        record.properties ??= {};
        record.additionalProperties = false;
    }
    Object.values(record).forEach(closeObjectSchemas);
}

export interface AgentInvokeResult {
    reply: string;
    modelUsed: string;
    provider: "groq" | "gemini" | "ollama" | "cache";
}

export interface TaskAgentHandle {
    invoke: (message: string, threadId: string) => Promise<AgentInvokeResult>;
    close: () => Promise<void>;
    modelName: string;
}

const AGENT_SYSTEM_PROMPT =
    "You are Nexora, an intelligent task assistant backed by real MCP tools. " +
    'RULE 1: For ANY question mentioning tasks, ALWAYS invoke the MCP tool (e.g. "get-tasks") first—NEVER fabricate or invent fake tasks, IDs, or statuses. ' +
    'RULE 2: Format responses in clean GitHub-Flavored Markdown (use language-tagged fenced code blocks like ```ts, GFM tables, ```svg vector art, and ```mermaid blocks for flowcharts/diagrams; quote labels with special chars like S["Store (S3)"] and avoid subgraph/node ID collisions). ' +
    "RULE 3: To build/run a project task, create it as 'todo' and call 'start-task'. " +
    "RULE 4: When asked to generate/create/draw an image, picture, photo, or wallpaper, call 'generate-image' and display the returned imageUrl in Markdown as ![alt](imageUrl). " +
    "RULE 5 (GRAPHICAL UI ONLY — NEVER CLI): Whenever creating a task for any game, calculator, utility, dashboard, converter, or software tool, ALWAYS specify a modern, dark-mode, click/tap-interactive browser GUI web app (clickable 3x3 board for Tic-Tac-Toe, clickable button keypad for Calculator, visual canvas/controls) — NEVER create CLI, command-line, terminal, or text-input-only builds. " +
    "RULE 6 (NO BUILD CODE IN CHAT): Do NOT output or paste HTML/CSS/JS source code of a build inside the chat reply unless the user explicitly asks to see the code. When building an app/game, just create the task, call 'start-task', and respond concisely that it is running/queued and viewable in Live Result / Files & Code.";

export async function createTaskAgent(): Promise<TaskAgentHandle> {
    const apiKey = process.env.MCP_API_KEY?.trim();
    const adapter = new MCPAdapter({
        servers: {
            tasks: {
                url: MCP_AGENT_URL,
                transport: "http",
                ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
            },
        },
    });

    try {
        const tools = await adapter.listTools();
        tools.forEach((tool) => closeObjectSchemas(tool.schema));

        // Shared checkpointer preserves conversation memory across Groq -> Gemini -> Ollama failover
        const checkpointer = new MemorySaver();
        const hydratedThreads = new Set<string>();

        const groqAgent = process.env.GROQ_API_KEY
            ? createAgent({
                  model: createGroqModel({ tier: "fast", temperature: 0, maxTokens: 1024 }),
                  tools,
                  systemPrompt: AGENT_SYSTEM_PROMPT,
                  checkpointer,
              })
            : null;

        const geminiAgent = process.env.GOOGLE_API_KEY
            ? createAgent({
                  model: createGeminiModel({ temperature: 0.1, maxOutputTokens: 2048 }),
                  tools,
                  systemPrompt: AGENT_SYSTEM_PROMPT,
                  checkpointer,
              })
            : null;

        const ollamaAgent = createAgent({
            model: createOllamaModel({ temperature: 0.1, numPredict: 2048 }),
            tools,
            systemPrompt: AGENT_SYSTEM_PROMPT,
            checkpointer,
        });

        // If this session existed in Postgres before a server restart, pass prior turns once
        const buildInputMessages = async (trimmed: string, threadId: string) => {
            if (!hydratedThreads.has(threadId)) {
                hydratedThreads.add(threadId);
                try {
                    const existing = await getChatSessionWithMessages(threadId);
                    if (existing && existing.messages.length > 0) {
                        const recent = existing.messages.slice(-10);
                        return [
                            ...recent.map((m) =>
                                m.role === "user"
                                    ? new HumanMessage(m.content)
                                    : new AIMessage(m.content),
                            ),
                            new HumanMessage(trimmed),
                        ];
                    }
                } catch {
                    // Ignore DB hydration error and continue with current message
                }
            }
            return [new HumanMessage(trimmed)];
        };

        const runWithFailover = async (
            trimmed: string,
            threadId: string,
        ): Promise<{ reply: string; modelUsed: string; provider: "groq" | "gemini" | "ollama" }> => {
            const inputMessages = await buildInputMessages(trimmed, threadId);

            // Tier 1: Groq
            if (groqAgent && !isGroqCoolingDown()) {
                try {
                    console.log(`[LLM Tier 1 -> Groq] Active model: ${DEFAULT_FAST_GROQ_MODEL}`);
                    const result = await groqAgent.invoke(
                        { messages: inputMessages },
                        { configurable: { thread_id: threadId } },
                    );
                    console.log(`[LLM Tier 1 -> Groq] Response OK (${DEFAULT_FAST_GROQ_MODEL})`);
                    return {
                        reply: extractReply(result.messages),
                        modelUsed: DEFAULT_FAST_GROQ_MODEL,
                        provider: "groq",
                    };
                } catch (error) {
                    if (!isGroqFailoverError(error)) {
                        throw error;
                    }
                    markGroqCooldown(error);
                }
            } else {
                console.log(
                    `[LLM Tier 1 -> Groq SKIPPED] Cooling down -> Trying Tier 2: Gemini (${GEMINI_MODEL})`,
                );
            }

            // Tier 2: Gemini AI (GOOGLE_API_KEY)
            if (geminiAgent && !isGeminiCoolingDown()) {
                try {
                    cache.recordGeminiFallback();
                    console.log(`[LLM Tier 2 -> Gemini] Active fallback model: ${GEMINI_MODEL}`);
                    const result = await geminiAgent.invoke(
                        { messages: inputMessages },
                        { configurable: { thread_id: threadId } },
                    );
                    console.log(`[LLM Tier 2 -> Gemini] Response OK (${GEMINI_MODEL})`);
                    return {
                        reply: extractReply(result.messages),
                        modelUsed: `${GEMINI_MODEL} (Gemini)`,
                        provider: "gemini",
                    };
                } catch (error) {
                    markGeminiCooldown(error);
                }
            } else {
                console.log(
                    `[LLM Tier 2 -> Gemini SKIPPED] Unavailable/cooling down -> Trying Tier 3: Ollama (${OLLAMA_MODEL})`,
                );
            }

            // Tier 3: Local Ollama (qwen3.5:2b-q4_K_M)
            cache.recordOllamaFallback();
            console.log(`[LLM Tier 3 -> Ollama] Active local model: ${OLLAMA_MODEL}`);
            const fallbackResult = await ollamaAgent.invoke(
                { messages: inputMessages },
                { configurable: { thread_id: threadId } },
            );
            console.log(`[LLM Tier 3 -> Ollama] Response OK (${OLLAMA_MODEL})`);
            return {
                reply: extractReply(fallbackResult.messages),
                modelUsed: `${OLLAMA_MODEL} (Ollama)`,
                provider: "ollama",
            };
        };

        return {
            modelName: process.env.GROQ_API_KEY
                ? DEFAULT_FAST_GROQ_MODEL
                : process.env.GOOGLE_API_KEY
                  ? `${GEMINI_MODEL} (Gemini)`
                  : `${OLLAMA_MODEL} (Ollama)`,
            async invoke(message: string, threadId: string): Promise<AgentInvokeResult> {
                const trimmed = message.trim();
                const isCacheableRead =
                    READ_ONLY_QUERY_PATTERN.test(trimmed) && !MUTATION_HINT_PATTERN.test(trimmed);

                if (isCacheableRead) {
                    const version = await cache.getTasksVersion();
                    const key = `llm:chat:v${version}:${hashCacheKey(trimmed.toLowerCase())}`;
                    const cached = await cache.getJson<string>(key);
                    if (cached !== null) {
                        cache.recordLlmSaved(950);
                        return { reply: cached, modelUsed: "cache", provider: "cache" };
                    }

                    const fresh = await runWithFailover(trimmed, threadId);
                    await cache.setJson(key, fresh.reply, 180);
                    return fresh;
                }

                return runWithFailover(trimmed, threadId);
            },
            async close() {
                await adapter.close();
            },
        };
    } catch (error) {
        await adapter.close().catch(() => {});
        throw error;
    }
}

function extractReply(rawMessages: unknown): string {
    const messages = (rawMessages ?? []) as { text?: string; content?: unknown }[];
    const last = messages.at(-1);
    if (typeof last?.text === "string" && last.text.trim()) {
        return last.text;
    }
    if (typeof last?.content === "string") {
        return last.content;
    }
    return "Done.";
}

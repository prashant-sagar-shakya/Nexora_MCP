import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/database.js";
import { chatMessages, chatSessions } from "../db/schema.js";

export type ChatSessionRecord = typeof chatSessions.$inferSelect;
export type ChatMessageRecord = typeof chatMessages.$inferSelect;

export interface ChatSessionSummary extends ChatSessionRecord {
    messageCount: number;
    lastMessage: string | null;
}

export async function listChatSessions(): Promise<ChatSessionSummary[]> {
    const sessions = await db.query.chatSessions.findMany({
        orderBy: [desc(chatSessions.updatedAt)],
    });

    if (sessions.length === 0) return [];

    const counts = await db
        .select({
            sessionId: chatMessages.sessionId,
            count: sql<number>`count(*)::int`,
        })
        .from(chatMessages)
        .groupBy(chatMessages.sessionId);

    const countMap = new Map(counts.map((c) => [c.sessionId, c.count]));

    const latestRows = await db.query.chatMessages.findMany({
        orderBy: [desc(chatMessages.createdAt)],
        limit: 100,
    });
    const lastMsgMap = new Map<string, string>();
    for (const row of latestRows) {
        if (!lastMsgMap.has(row.sessionId)) {
            lastMsgMap.set(row.sessionId, row.content.slice(0, 110));
        }
    }

    return sessions.map((s) => ({
        ...s,
        messageCount: countMap.get(s.id) ?? 0,
        lastMessage: lastMsgMap.get(s.id) ?? null,
    }));
}

export async function createChatSession(title = "New Chat"): Promise<ChatSessionRecord> {
    const cleanTitle = title.trim().slice(0, 120) || "New Chat";
    const [session] = await db
        .insert(chatSessions)
        .values({ title: cleanTitle })
        .returning();
    return session;
}

export async function ensureChatSession(sessionId?: string, fallbackTitle?: string): Promise<ChatSessionRecord> {
    if (sessionId) {
        const existing = await db.query.chatSessions.findFirst({
            where: eq(chatSessions.id, sessionId),
        });
        if (existing) return existing;
    }
    const title = fallbackTitle?.trim().slice(0, 60) || "New Chat";
    const [created] = await db
        .insert(chatSessions)
        .values({
            ...(sessionId ? { id: sessionId } : {}),
            title,
        })
        .returning();
    return created;
}

export async function getChatSessionWithMessages(sessionId: string): Promise<{
    session: ChatSessionRecord;
    messages: ChatMessageRecord[];
} | null> {
    const session = await db.query.chatSessions.findFirst({
        where: eq(chatSessions.id, sessionId),
    });
    if (!session) return null;

    const messages = await db.query.chatMessages.findMany({
        where: eq(chatMessages.sessionId, sessionId),
        orderBy: [asc(chatMessages.createdAt)],
    });

    return { session, messages };
}

export async function renameChatSession(id: string, title: string): Promise<ChatSessionRecord | null> {
    const cleanTitle = title.trim().slice(0, 120);
    if (!cleanTitle) return null;
    const [updated] = await db
        .update(chatSessions)
        .set({ title: cleanTitle, updatedAt: new Date() })
        .where(eq(chatSessions.id, id))
        .returning();
    return updated ?? null;
}

export async function deleteChatSession(id: string): Promise<ChatSessionRecord | null> {
    const [deleted] = await db.delete(chatSessions).where(eq(chatSessions.id, id)).returning();
    return deleted ?? null;
}

export async function appendChatMessage(input: {
    sessionId: string;
    role: "user" | "assistant";
    content: string;
    modelUsed?: string;
    provider?: string;
}): Promise<ChatMessageRecord> {
    const [msg] = await db
        .insert(chatMessages)
        .values({
            sessionId: input.sessionId,
            role: input.role,
            content: input.content,
            modelUsed: input.modelUsed ?? null,
            provider: input.provider ?? null,
        })
        .returning();

    await db
        .update(chatSessions)
        .set({ updatedAt: new Date() })
        .where(eq(chatSessions.id, input.sessionId));

    return msg;
}

export async function updateChatMessage(id: string, content: string): Promise<ChatMessageRecord | null> {
    const [updated] = await db
        .update(chatMessages)
        .set({ content: content.trim() })
        .where(eq(chatMessages.id, id))
        .returning();
    return updated ?? null;
}

export async function deleteChatMessage(id: string): Promise<ChatMessageRecord | null> {
    const [deleted] = await db.delete(chatMessages).where(eq(chatMessages.id, id)).returning();
    return deleted ?? null;
}

import { index, integer, jsonb, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const TaskStatus = pgEnum("task_status", ["todo", "in_progress", "completed"]);
export const TaskPriority = pgEnum("task_priority", ["low", "medium", "high"]);

export interface TaskResultFile {
  path: string;
  content: string;
  language?: string;
}

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    status: TaskStatus("status").notNull().default("todo"),
    priority: TaskPriority("priority").notNull().default("medium"),
    progress: integer("progress").notNull().default(0),
    progressStage: text("progress_stage").notNull().default("Ready"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    etaAt: timestamp("eta_at", { withTimezone: true }),
    resultType: text("result_type"),
    resultContent: text("result_content"),
    resultFiles: jsonb("result_files").$type<TaskResultFile[]>(),
    resultSummary: text("result_summary"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("tasks_status_idx").on(table.status),
    index("tasks_priority_idx").on(table.priority),
    index("tasks_created_at_idx").on(table.createdAt),
  ],
);

export const chatSessions = pgTable(
  "chat_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull().default("New Chat"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index("chat_sessions_updated_at_idx").on(table.updatedAt)],
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    role: text("role").$type<"user" | "assistant">().notNull(),
    content: text("content").notNull(),
    modelUsed: text("model_used"),
    provider: text("provider"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("chat_messages_session_id_idx").on(table.sessionId),
    index("chat_messages_created_at_idx").on(table.createdAt),
  ],
);

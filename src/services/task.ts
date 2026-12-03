import { desc, eq } from "drizzle-orm";
import { cache } from "../cache/redis.js";
import { db } from "../db/database.js";
import { TaskResultFile, tasks } from "../db/schema.js";

export type TaskRecord = typeof tasks.$inferSelect;

type TaskInput = {
    title: string;
    description: string;
    status: TaskRecord["status"];
    priority: TaskRecord["priority"];
};

export type TaskExecutionPatch = Partial<
    Pick<
        TaskRecord,
        | "status"
        | "progress"
        | "progressStage"
        | "startedAt"
        | "etaAt"
        | "resultType"
        | "resultContent"
        | "resultFiles"
        | "resultSummary"
        | "errorMessage"
    >
>;

const TASKS_ALL_KEY = "tasks:all";
const taskKey = (id: string) => `tasks:id:${id}`;

function hydrateDate(val: Date | string | null | undefined): Date | null {
    if (!val) return null;
    return val instanceof Date ? val : new Date(val);
}

function hydrateTask(row: TaskRecord): TaskRecord {
    return {
        ...row,
        startedAt: hydrateDate(row.startedAt),
        etaAt: hydrateDate(row.etaAt),
        resultFiles: Array.isArray(row.resultFiles) ? (row.resultFiles as TaskResultFile[]) : null,
        createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt),
    };
}

async function invalidateTaskCache(id?: string): Promise<void> {
    const keys = id ? [TASKS_ALL_KEY, taskKey(id)] : [TASKS_ALL_KEY];
    await Promise.all([cache.del(...keys), cache.bumpTasksVersion()]);
}

export const createTask = async (task: TaskInput) => {
    const initialProgress =
        task.status === "completed" ? 100 : task.status === "in_progress" ? 50 : 0;
    const initialStage =
        task.status === "completed"
            ? "Completed"
            : task.status === "in_progress"
              ? "In progress"
              : "Ready";

    const newTask = await db
        .insert(tasks)
        .values({
            ...task,
            progress: initialProgress,
            progressStage: initialStage,
        })
        .returning();

    await invalidateTaskCache(newTask[0]?.id);
    return newTask;
};

export const getAllTasks = async (): Promise<TaskRecord[]> => {
    const { value } = await cache.getOrSet(
        TASKS_ALL_KEY,
        60,
        () => db.query.tasks.findMany({ orderBy: [desc(tasks.createdAt)] }),
        "db",
    );
    return value.map(hydrateTask);
};

export const getTaskById = async (id: string): Promise<TaskRecord | undefined> => {
    const { value } = await cache.getOrSet(
        taskKey(id),
        120,
        async () => (await db.query.tasks.findFirst({ where: eq(tasks.id, id) })) ?? null,
        "db",
    );
    return value ? hydrateTask(value) : undefined;
};

export const updateTaskDetails = async (
    id: string,
    task: Pick<TaskInput, "title" | "description" | "status" | "priority">,
) => {
    const patch: Partial<TaskRecord> = { ...task };
    if (task.status === "todo") {
        patch.progress = 0;
        patch.progressStage = "Ready";
        patch.startedAt = null;
        patch.etaAt = null;
    } else if (task.status === "completed") {
        patch.progress = 100;
        patch.progressStage = "Completed";
        patch.etaAt = null;
    }

    const [updatedTask] = await db
        .update(tasks)
        .set(patch)
        .where(eq(tasks.id, id))
        .returning();

    await invalidateTaskCache(id);
    return updatedTask;
};

export const updateTaskExecutionState = async (id: string, patch: TaskExecutionPatch) => {
    const [updatedTask] = await db
        .update(tasks)
        .set(patch)
        .where(eq(tasks.id, id))
        .returning();

    await invalidateTaskCache(id);
    return updatedTask;
};

export const deleteTask = async (id: string) => {
    const [deletedTask] = await db.delete(tasks).where(eq(tasks.id, id)).returning();
    await invalidateTaskCache(id);
    return deletedTask;
};

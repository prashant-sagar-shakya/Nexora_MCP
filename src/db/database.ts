import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is not set. Add it to .env, then start Postgres with npm run db:up.");
}

const useSsl =
  process.env.DATABASE_SSL === "true" ||
  /[?&]sslmode=(require|verify-ca|verify-full)/i.test(connectionString);

const rejectUnauthorized = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false";

const client = postgres(connectionString, {
  max: Number(process.env.PG_POOL_MAX ?? 10),
  idle_timeout: Number(process.env.PG_IDLE_TIMEOUT ?? 20),
  connect_timeout: Number(process.env.PG_CONNECT_TIMEOUT ?? 10),
  ...(useSsl ? { ssl: { rejectUnauthorized } } : {}),
});

export const db = drizzle(client, { schema });

export async function closeDatabase(): Promise<void> {
  await client.end({ timeout: 5 });
}

export { client, schema };

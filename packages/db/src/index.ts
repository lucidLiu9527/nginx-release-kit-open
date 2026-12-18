import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import {
  sqliteTable,
  text,
  integer,
  primaryKey,
} from "drizzle-orm/sqlite-core";
import { and, eq } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { type TaskEvent } from "@nginx-release-kit/contracts";

const records = sqliteTable(
  "records",
  {
    kind: text("kind").notNull(),
    id: text("id").notNull(),
    value: text("value").notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.id] })],
);
const events = sqliteTable("events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: text("job_id").notNull(),
  value: text("value").notNull(),
});

export class Store {
  readonly sqlite: Database.Database;
  readonly orm;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.sqlite = new Database(path.join(directory, "ngrk.sqlite"));
    if (Number(this.sqlite.pragma("user_version", { simple: true })) > 1) {
      this.sqlite.close();
      throw new Error("数据库由更高版本创建，请使用兼容版本的工具");
    }
    this.sqlite.pragma("journal_mode = WAL");
    this.sqlite.pragma("foreign_keys = ON");
    this.sqlite.pragma("busy_timeout = 5000");
    this.sqlite.pragma("synchronous = FULL");
    this.sqlite.exec(
      "CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, value TEXT NOT NULL); CREATE INDEX IF NOT EXISTS events_job ON events(job_id,id); PRAGMA user_version = 1;",
    );
    this.orm = drizzle(this.sqlite);
  }
  list<T>(kind: string): T[] {
    return this.orm
      .select()
      .from(records)
      .where(eq(records.kind, kind))
      .all()
      .map((r) => JSON.parse(r.value) as T);
  }
  get<T>(kind: string, id: string): T | undefined {
    const r = this.orm
      .select()
      .from(records)
      .where(and(eq(records.kind, kind), eq(records.id, id)))
      .get();
    return r ? (JSON.parse(r.value) as T) : undefined;
  }
  put<T extends { id: string }>(kind: string, value: T) {
    this.orm
      .insert(records)
      .values({ kind, id: value.id, value: JSON.stringify(value) })
      .onConflictDoUpdate({
        target: [records.kind, records.id],
        set: { value: JSON.stringify(value) },
      })
      .run();
    return value;
  }
  remove(kind: string, id: string) {
    this.orm
      .delete(records)
      .where(and(eq(records.kind, kind), eq(records.id, id)))
      .run();
  }
  transaction<T>(fn: () => T): T {
    return this.sqlite.transaction(fn)();
  }
  event(event: Omit<TaskEvent, "id">): TaskEvent {
    const result = this.orm
      .insert(events)
      .values({ jobId: event.jobId, value: JSON.stringify(event) })
      .run();
    return { ...event, id: Number(result.lastInsertRowid) };
  }
  deleteEvents(jobId: string) {
    this.orm.delete(events).where(eq(events.jobId, jobId)).run();
  }
  events(jobId: string, after = 0): TaskEvent[] {
    return this.sqlite
      .prepare(
        "SELECT id,value FROM events WHERE job_id = ? AND id > ? ORDER BY id LIMIT 2000",
      )
      .all(jobId, after)
      .map((row) => {
        const r = row as { id: number; value: string };
        return { ...JSON.parse(r.value), id: r.id };
      });
  }
  close() {
    this.sqlite.close();
  }
}

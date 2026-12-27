// PGlite is real Postgres compiled to WebAssembly, running inside this Node process.
// One process may open a data folder at a time, so only the web server does (the MCP server calls it over HTTP).
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

export type Db = PGlite;
export type Queryable = Pick<PGlite | Transaction, "query">;

export async function openDb(dataDir?: string): Promise<Db> {
  const db = await PGlite.create(dataDir); // no folder = in memory (tests)
  await db.exec(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
  return db;
}

/** `q` is the transaction when the entry must be saved together with the change it describes. */
export async function audit(q: Queryable, ops: { sandbox: string; now: () => Date }, actor: string, event: string, subject: string, detail: object = {}) {
  await q.query("INSERT INTO audit_log (sandbox, at, actor, event, subject, detail) VALUES ($1, $2, $3, $4, $5, $6)", [ops.sandbox, ops.now(), actor, event, subject, detail]);
}

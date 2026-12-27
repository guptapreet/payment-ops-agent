// A database made by the first version must keep its data when the new version opens it.
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.js";

test("an old database is upgraded in place, and opening it again changes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "payment-ops-upgrade-"));
  try {
    const old = await PGlite.create(dir);
    await old.exec(readFileSync(new URL("./fixtures/schema-2026-12-22.sql", import.meta.url), "utf8"));
    await old.exec(`INSERT INTO approvals (requested_by, action, target_id, customer_id, amount, currency, reason, facts, action_hash, status, created_at, expires_at)
                      VALUES ('mcp', 'refund', 'ch_1', 'cus_1', 100, 'inr', 'x', '{}', 'h', 'approved', now(), now());
                    INSERT INTO audit_log (at, actor, event, subject, detail) VALUES (now(), 'mcp', 'approval.requested', 'approval:1', '{}');`);
    await old.close();
    for (let i = 0; i < 2; i++) {
      const db = await openDb(dir);
      assert.deepEqual((await db.query("SELECT sandbox, status, tries FROM approvals")).rows, [{ sandbox: "main", status: "approved", tries: 0 }]);
      assert.deepEqual((await db.query("SELECT sandbox, event FROM audit_log")).rows, [{ sandbox: "main", event: "approval.requested" }]);
      await assert.rejects(db.query("INSERT INTO audit_log (at, actor, event, subject, detail) VALUES (now(), 'a', 'b', 'c', '{}')"), /sandbox/); // no silent default
      await assert.rejects(db.query("DELETE FROM audit_log"), /append-only/);
      await db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

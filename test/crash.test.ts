// Real crashes: a child process is killed with SIGKILL at the worst moment, then a new process continues on its files.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { recoverAfterRestart, tick } from "../src/agent.js";
import { openDb, type Db } from "../src/db.js";
import { Simulator } from "../src/gateway/simulator.js";
import { lockDataDir } from "../src/lock.js";

const CHILD = fileURLToPath(new URL("./crashChild.ts", import.meta.url));

function runUntilKilled(dir: string, what: string) {
  return new Promise<NodeJS.Signals | null>((done, no) => {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD, dir, what], { stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", no).on("exit", (_code, signal) => done(signal));
  });
}

for (const what of ["refund", "retry"]) {
  test(`killed after the gateway did the ${what} but before we wrote it down: it happens once`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "payment-ops-crash-"));
    let db: Db | undefined;
    try {
      assert.equal(await runUntilKilled(dir, what), "SIGKILL");
      const { now, before } = JSON.parse(readFileSync(join(dir, "facts.json"), "utf8"));
      assert.equal(before, what === "refund" ? "approved" : "running"); // our database had no idea

      let clock = new Date(now);
      db = await openDb(join(dir, "db"));
      const sim = new Simulator({ webhookSecret: "s", now: () => clock, file: join(dir, "simulator.json") });
      const ops = { db, sandbox: "main", gateway: sim, startChat: null, now: () => clock };
      await recoverAfterRestart(ops);
      for (let i = 0; i < 3; i++) {
        clock = new Date(clock.getTime() + 60_000);
        await tick(ops);
      }
      const charges = Object.values(sim.state.customers).flatMap((c) => c.charges);
      if (what === "refund") {
        assert.equal((await db.query<any>("SELECT status FROM approvals")).rows[0].status, "executed");
        assert.equal(charges[0].refunded, charges[0].amount / 2); // half, so a second half would have been possible
      } else {
        assert.equal((await db.query<any>("SELECT status FROM scheduled_retries")).rows[0].status, "done");
        assert.equal(charges.filter((c) => c.status === "succeeded").length, 1);
      }
    } finally {
      await db?.close(); // also after a failure, otherwise the test process never ends
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a data folder in use by a living process is refused; a lock left by a dead one is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "payment-ops-lock-"));
  try {
    writeFileSync(join(dir, "server.lock"), String(process.ppid));
    assert.throws(() => lockDataDir(dir), /in use by process/);
    writeFileSync(join(dir, "server.lock"), "99999999"); // above the highest possible process id
    lockDataDir(dir)();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

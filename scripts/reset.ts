// Deletes the demo data (database + simulator state) of this project. Stop the server first.
// Only names our own files, so a wrong DATA_DIR can't empty some other folder.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../src/env.js";
import { lockDataDir } from "../src/lock.js";

const unlock = lockDataDir(DATA_DIR); // throws while a server is using it
for (const name of ["db", "simulator.json", "mcp-token"]) rmSync(join(DATA_DIR, name), { recursive: true, force: true });
unlock();
console.log(`Deleted the demo data in ${DATA_DIR}`);

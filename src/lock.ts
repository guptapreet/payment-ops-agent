// PGlite does not notice when a second process opens the same folder, and that damages the data. So we check.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only asks whether the process exists
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // exists, but belongs to another user
  }
}

/** Returns the function that gives the folder back. */
export function lockDataDir(dir: string): () => void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "server.lock");
  try {
    writeFileSync(file, String(process.pid), { flag: "wx" }); // wx = fail if it exists
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const owner = Number(readFileSync(file, "utf8"));
    if (owner > 0 && owner !== process.pid && isRunning(owner)) throw new Error(`${dir} is in use by process ${owner}. Stop it first, or delete ${file} if that is a different program.`);
    writeFileSync(file, String(process.pid)); // left over from a crash
  }
  return () => rmSync(file, { force: true });
}

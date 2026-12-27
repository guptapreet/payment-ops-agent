// A daily limit on calls to the model, for everybody together and for one visitor. Kept in the database, so it
// survives a restart wherever the disk does. Refusing is not an error: the case simply goes to a person.
import type { Db } from "./db.js";
import { ModelUnavailable } from "./llm.js";

export interface ModelLimits {
  perDay: number;
  perSandbox: number;
}
const today = () => new Date().toISOString().slice(0, 10); // real time, not the demo's "skip 3 days" clock

/** Counts one call before it is made, or throws. The count and the check are one statement, so 50 callers at once can't slip past. */
export async function takeModelCall(db: Db, limits: ModelLimits, sandbox: string): Promise<void> {
  await db.transaction(async (tx) => {
    const take = async (scope: string, max: number) => {
      const { rows } = await tx.query(
        `INSERT INTO model_usage (day, scope, calls) SELECT $1, $2, 1 WHERE $3 > 0
           ON CONFLICT (day, scope) DO UPDATE SET calls = model_usage.calls + 1 WHERE model_usage.calls < $3 RETURNING calls`,
        [today(), scope, max],
      );
      return rows.length === 1;
    };
    // Throwing undoes both counts.
    if (!(await take(`sandbox:${sandbox}`, limits.perSandbox))) throw new ModelUnavailable("this sandbox has used its model calls for today");
    if (!(await take("all", limits.perDay))) throw new ModelUnavailable("the demo has used its model calls for today");
  });
}

export async function modelCallsLeft(db: Db, limits: ModelLimits, sandbox: string): Promise<number> {
  const { rows } = await db.query<{ scope: string; calls: number }>("SELECT scope, calls FROM model_usage WHERE day = $1 AND scope IN ('all', $2)", [today(), `sandbox:${sandbox}`]);
  const used = (scope: string) => rows.find((r) => r.scope === scope)?.calls ?? 0;
  return Math.max(0, Math.min(limits.perDay - used("all"), limits.perSandbox - used(`sandbox:${sandbox}`)));
}

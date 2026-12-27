// Loads this project's own .env (never another project's), then exposes the settings. A bad value stops the start.
// Real environment variables win over .env.
import dotenv from "dotenv";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });

const count = (fallback: number) => z.coerce.number().int().min(0).default(fallback);
const settings = z
  .object({
    PORT: count(3020),
    DATA_DIR: z.string().min(1).default(fileURLToPath(new URL("../data", import.meta.url))),
    PUBLIC_DEMO: z.enum(["0", "1"]).default("0"),
    GATEWAY: z.enum(["simulator", "stripe"]).default("simulator"),
    MODEL_CALLS_PER_DAY: count(200),
    MODEL_CALLS_PER_SANDBOX: count(30), // public demo only
  })
  .parse(process.env);

export const PORT = settings.PORT;
export const DATA_DIR = resolve(settings.DATA_DIR);
export const PUBLIC_DEMO = settings.PUBLIC_DEMO === "1";
export const GATEWAY = settings.GATEWAY;
export const MODEL_LIMITS = { perDay: settings.MODEL_CALLS_PER_DAY, perSandbox: PUBLIC_DEMO ? settings.MODEL_CALLS_PER_SANDBOX : settings.MODEL_CALLS_PER_DAY };

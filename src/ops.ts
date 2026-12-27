// Everything the parts share, passed in so tests can swap the clock, gateway and model.
import type { Db } from "./db.js";
import type { PaymentsGateway } from "./gateway/types.js";
import type { StartChat } from "./llm.js";

export interface Ops {
  db: Db;
  sandbox: string; // whose data this is. Every query filters on it
  gateway: PaymentsGateway;
  startChat: StartChat | null; // null = no model: cases that need judgement go to a person
  takeModelCall?: () => Promise<void>; // called before every request to the model; throws when the daily limit is used up
  now: () => Date;
}

/** How long to wait before try number `tries` + 1: 5 s, 10 s, 20 s ... at most 30 min. */
export const backoffMs = (tries: number) => Math.min(5_000 * 2 ** Math.max(0, tries - 1), 30 * 60_000);

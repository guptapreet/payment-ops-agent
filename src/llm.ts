// The only file that knows which LLM provider we use. Same small `Chat` interface as 01-billing-copilot.
// Tests use test/scriptedFakeLlm.ts, which implements the same interface with pre-written replies.
import { GoogleGenAI, type Content, type FunctionDeclaration } from "@google/genai";
import { z } from "zod";
import { log } from "./log.js";

export interface ToolSpec {
  name: string;
  description: string;
  input: z.ZodType;
}
export interface ToolCall {
  id?: string;
  name: string;
  args: unknown;
}
export interface ToolOutput {
  call: ToolCall;
  ok: boolean;
  payload: unknown; // tool data, or an error message
}
export interface Turn {
  text: string;
  toolCalls: ToolCall[];
  usage: { inputTokens: number; outputTokens: number };
}
export interface Chat {
  send(userText: string): Promise<Turn>;
  sendToolOutputs(outputs: ToolOutput[]): Promise<Turn>;
}
/** `beforeCall` runs before every request to the provider, repeats included. It may throw to forbid the request. */
export type StartChat = (opts: { system: string; tools: ToolSpec[]; beforeCall?: () => Promise<void> }) => Chat;

/** The model can't be used right now. The message is safe to show to anyone; the provider's own text only goes to the log. */
export class ModelUnavailable extends Error {}

const ATTEMPT_TIMEOUT_MS = 15_000;
const WAITS_MS = [500, 2_000]; // so at most 3 attempts

/** Repeats a request after a short outage. A used-up quota is not repeated: that would only burn more of it. */
export async function withRetry<T>(request: () => Promise<T>, beforeCall?: () => Promise<void>, waits = WAITS_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await beforeCall?.();
    try {
      return await request();
    } catch (err) {
      const status = (err as { status?: number }).status; // undefined = no answer at all: network error or timeout
      const temporary = status === undefined || status >= 500;
      log("warn", "model.error", { attempt: attempt + 1, status: status ?? "no answer", error: String(err).slice(0, 300) });
      if (status === 429) throw new ModelUnavailable("the free model quota is used up for now");
      if (!temporary) throw new ModelUnavailable("the model refused the request");
      if (attempt >= waits.length) throw new ModelUnavailable("the model is not answering right now");
      await new Promise((r) => setTimeout(r, waits[attempt] * (0.5 + Math.random()))); // random, so many callers don't return together
    }
  }
}

// ---------------- Gemini adapter ----------------

export const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite"; // the model 01-billing-copilot runs on

/** null when there is no key: the agent then sends judgement cases to a person instead of failing. */
export const geminiOrNull = (): StartChat | null => (process.env.GEMINI_API_KEY ? startGeminiChat : null);

export const startGeminiChat: StartChat = (opts) => {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const functionDeclarations: FunctionDeclaration[] = opts.tools.map((t) => ({
    name: t.name,
    description: t.description,
    // The same zod schema that validates input on the server also tells the model what to send.
    parametersJsonSchema: z.toJSONSchema(t.input, { io: "input" }),
  }));

  // Gemini keeps no server-side state, so we resend the whole history each turn.
  const history: Content[] = [];

  async function generate(): Promise<Turn> {
    const res = await withRetry(
      () => ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: history,
        config: { systemInstruction: opts.system, tools: [{ functionDeclarations }], temperature: 0, httpOptions: { timeout: ATTEMPT_TIMEOUT_MS } },
      }),
      opts.beforeCall,
    );
    // Keep the model's message exactly as returned (it can carry hidden "thought signatures" Gemini needs back).
    const content = res.candidates?.[0]?.content;
    if (content) history.push(content);
    return {
      text: (content?.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join(""),
      toolCalls: (res.functionCalls ?? []).map((fc) => ({ id: fc.id, name: fc.name ?? "", args: fc.args ?? {} })),
      usage: {
        inputTokens: res.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0),
      },
    };
  }

  return {
    async send(userText) {
      history.push({ role: "user", parts: [{ text: userText }] });
      return generate();
    },
    async sendToolOutputs(outputs) {
      history.push({
        role: "user",
        parts: outputs.map((o) => ({
          functionResponse: { id: o.call.id, name: o.call.name, response: o.ok ? { output: o.payload } : { error: o.payload } },
        })),
      });
      return generate();
    },
  };
};

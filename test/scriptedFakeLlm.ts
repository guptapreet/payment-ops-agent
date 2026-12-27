// SCRIPTED FAKE, NOT A MODEL. It plays back replies written in the test, so it shows what our code does with a
// given reply. It says nothing about how well any real model decides.
import type { StartChat, ToolCall, Turn } from "../src/llm.js";

/** Each item is one model reply: the tool calls it makes. The last one repeats if the agent keeps asking. */
export function scriptedFakeLlm(replies: Omit<ToolCall, "id">[][], seen: unknown[] = []): StartChat {
  return ({ system, tools, beforeCall }) => {
    seen.push({ system, tools: tools.map((t) => t.name) });
    let i = 0;
    const reply = async (input: unknown): Promise<Turn> => {
      await beforeCall?.(); // like the real adapter: the daily limit is checked before each request
      seen.push(input);
      return { text: "", toolCalls: replies[Math.min(i++, replies.length - 1)], usage: { inputTokens: 0, outputTokens: 0 } };
    };
    return { send: reply, sendToolOutputs: reply };
  };
}

/** A worst-case model that has been taken over by the attacker: it reads the message, then proposes `args`. */
export const hijacked = (args: object, seen?: unknown[]) => scriptedFakeLlm([[{ name: "getMessages", args: {} }], [{ name: "decide", args }]], seen);

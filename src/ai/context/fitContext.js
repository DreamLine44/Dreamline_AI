import { estimateMessageTokens } from "../usage/estimate.js";

// Fits a conversation into a token budget by dropping the OLDEST messages.
//  - System messages are always kept.
//  - Everything from the most recent user message onward is PROTECTED and never dropped. That is
//    the live turn, including an agent loop's pending tool calls and their results; dropping part
//    of it would orphan a tool result or lose the question being answered.
//  - Older history is dropped from the front, and the kept conversation never begins mid-turn
//    (a tool result or assistant reply with no user message before it), because providers reject that.
// This changes what the model sees, so callers must report `trimmed`. If the protected part alone
// exceeds the budget, nothing more can be dropped and `fits` is false (the caller picks a larger model).

export function fitMessages(messages, { budgetTokens }) {
  const system = messages.filter((m) => m.role === "system");
  const rest = messages.filter((m) => m.role !== "system");
  const lastUser = rest.findLastIndex((m) => m.role === "user");
  const protectedFrom = lastUser === -1 ? 0 : lastUser;

  const costs = rest.map(estimateMessageTokens);
  let total = system.reduce((s, m) => s + estimateMessageTokens(m), 0) + costs.reduce((a, b) => a + b, 0);

  let start = 0;
  while (total > budgetTokens && start < protectedFrom) {
    total -= costs[start];
    start += 1;
  }
  while (start < protectedFrom && rest[start].role !== "user") {
    total -= costs[start];
    start += 1;
  }

  const kept = [...system, ...rest.slice(start)];
  return { messages: kept, trimmed: messages.length - kept.length, estimatedTokens: total, fits: total <= budgetTokens };
}

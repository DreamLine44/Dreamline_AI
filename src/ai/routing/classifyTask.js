import { estimateMessagesTokens, estimateTokens } from "../usage/estimate.js";
import { textOf } from "../request.js";

// A cheap, deterministic HEURISTIC for "what kind of request is this and how hard". It reads
// keywords and sizes; it does not understand the request. It only nudges model scoring - hard
// requirements (tools, images, JSON...) come from the request itself, never from this guess.
// Callers that know better can pass an explicit task.

export const TaskType = Object.freeze({ GENERAL: "general", CODING: "coding", REASONING: "reasoning" });
export const Complexity = Object.freeze({ LOW: "low", MEDIUM: "medium", HIGH: "high" });

const CODE_WORDS = /\b(function|class|bug|stack ?trace|exception|compile[rd]?|refactor|regex|sql|npm|pip|import|def|const|let|var|async|await|typescript|javascript|python|java|rust|golang|html|css|api|endpoint|unit test|segfault|null pointer|syntax error)\b|=>|\.(js|ts|py|java|go|rs|cpp|jsx|tsx)\b/gi;
const REASON_WORDS = /\b(prove|derive|step[- ]by[- ]step|analy[sz]e|compare|trade-?offs?|why (does|is|do|are)|plan|strategy|optimi[sz]e|calculate|reason about|evaluate|diagnose|architecture)\b/gi;

export function classifyTask({ messages, explicit } = {}) {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const text = lastUser ? textOf(lastUser.content) : "";
  const lastTokens = estimateTokens(text);
  const totalTokens = estimateMessagesTokens(messages);

  const fences = (text.match(/```/g) ?? []).length / 2;
  const codeHits = (text.match(CODE_WORDS) ?? []).length;
  const reasonHits = (text.match(REASON_WORDS) ?? []).length;
  const signals = [];

  let type = TaskType.GENERAL;
  if (fences >= 1 || codeHits >= 2) {
    type = TaskType.CODING;
    signals.push(fences >= 1 ? "code_block" : "code_keywords");
  } else if (reasonHits >= 2 || (reasonHits >= 1 && lastTokens > 400)) {
    type = TaskType.REASONING;
    signals.push("reasoning_keywords");
  }

  let complexity = Complexity.LOW;
  if (lastTokens > 300 || totalTokens > 3000 || reasonHits >= 1 || type === TaskType.CODING) complexity = Complexity.MEDIUM;
  if (lastTokens > 1500 || totalTokens > 12_000 || reasonHits >= 3 || fences >= 3) complexity = Complexity.HIGH;

  if (explicit && (explicit.type || explicit.complexity)) {
    return {
      type: Object.values(TaskType).includes(explicit.type) ? explicit.type : type,
      complexity: Object.values(Complexity).includes(explicit.complexity) ? explicit.complexity : complexity,
      source: "caller",
      signals
    };
  }
  return { type, complexity, source: "heuristic", signals };
}

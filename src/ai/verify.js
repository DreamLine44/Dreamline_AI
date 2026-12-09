import { ErrorKind } from "./errors.js";

// Checks that a model's answer is usable BEFORE it is reported as a success. A failed check is
// treated like any other provider failure (retry / fail over), so a malformed answer is never
// handed to the caller as if it were fine. Limits: JSON is checked for validity and top-level
// type only - full JSON-schema validation is not implemented (no validator dependency yet).

export function verifyResponse(request, response) {
  const issues = [];
  const hasCalls = response.toolCalls?.length > 0;

  if (response.finishReason === "content_filter") {
    return {
      ok: false,
      empty: !hasCalls && !response.text?.trim(),
      kind: ErrorKind.CONTENT_FILTERED,
      issues: ["The model declined to complete the response because of content filtering."]
    };
  }

  if (!hasCalls && !response.text?.trim() && ["stop", "other", "length"].includes(response.finishReason)) {
    return { ok: false, empty: true, issues: ["The model returned an empty answer."] };
  }

  if (request.responseFormat && request.responseFormat.type !== "text" && !hasCalls && response.finishReason !== "length" && response.text?.trim()) {
    let parsed;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      issues.push("The answer was requested as JSON but is not valid JSON.");
    }
    if (parsed !== undefined && request.responseFormat.type === "json_schema") {
      const wanted = request.responseFormat.schema?.type;
      const actual = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed;
      if (typeof wanted === "string" && wanted !== actual && !(wanted === "integer" && actual === "number")) issues.push(`The JSON answer is ${actual} but the schema asks for ${wanted}.`);
    }
  }

  if (hasCalls) {
    const known = new Map((request.tools ?? []).map((t) => [t.name, t]));
    for (const call of response.toolCalls) {
      const tool = known.get(call.name);
      if (!tool) {
        issues.push(`The model called an unknown tool "${call.name}".`);
        continue;
      }
      if (call.argumentsError) issues.push(`Tool call "${call.name}": ${call.argumentsError}`);
      for (const key of tool.parameters?.required ?? []) {
        if (!(key in (call.arguments ?? {}))) issues.push(`Tool call "${call.name}" is missing the required argument "${key}".`);
      }
    }
  }
  return { ok: issues.length === 0, empty: false, issues };
}

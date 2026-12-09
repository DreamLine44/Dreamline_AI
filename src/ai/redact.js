// Provider error bodies and URLs can echo credentials back. Everything that becomes an error
// message or log field goes through here first.
const PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g, // Google API keys
  /gsk_[A-Za-z0-9]{10,}/g, // Groq keys
  /sk-or-[A-Za-z0-9_-]{10,}/g, // OpenRouter keys
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /([?&](?:key|api_key|apikey|access_token|token)=)[^&\s"']+/gi
];

export function redactSecrets(text, secrets = []) {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (match, prefix) => (prefix ? `${prefix}[redacted]` : "[redacted]"));
  }
  return out;
}

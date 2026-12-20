// Request bodies can carry a Bolna API key: most tools take an optional
// `api_key` argument, and a key can end up in any string field. Redact before
// a body goes into a log line.
const API_KEY_FIELD = /("api_key"\s*:\s*)"[^"]*"/gi;
const BOLNA_KEY = /(?:bn|sa)-[A-Za-z0-9_-]{4,}/g;

export function redactSecrets(text: string): string {
  return text.replace(API_KEY_FIELD, '$1"[redacted]"').replace(BOLNA_KEY, "[redacted]");
}

// Redact the whole body first, then cut it, so a key that straddles the
// cut-off point is never left half visible.
export function bodyPreview(text: string, max = 500): string {
  return redactSecrets(text).slice(0, max);
}

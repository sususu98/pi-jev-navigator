const REDACTED = '[REDACTED]';
const sensitiveKeys = new Set(['apikey', 'authorization', 'token', 'accesstoken', 'refreshtoken', 'secret', 'password']);
const isSensitiveKey = (key: string) => sensitiveKeys.has(key.toLowerCase().replace(/[-_]/g, ''));

/** Collect literal credential values, including unused nested project rules. */
export function sensitiveValues(value: unknown): string[] {
  const secrets = new Set<string>();
  const ordinaryVisited = new WeakSet<object>();
  const sensitiveVisited = new WeakSet<object>();
  const walk = (item: unknown, sensitive = false) => {
    if (typeof item === 'string') { if (sensitive && item) secrets.add(item); return; }
    const visited = sensitive ? sensitiveVisited : ordinaryVisited;
    if (!item || typeof item !== 'object' || visited.has(item)) return;
    visited.add(item);
    for (const [key, child] of Object.entries(item)) walk(child, sensitive || isSensitiveKey(key));
  };
  walk(value);
  return [...secrets];
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g,
  /\$argon2(?:id|i|d)\$[^\s'"]+/g,
  /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g,
];

/** Masks well-known secret formats before text leaves the machine or is persisted. */
export function redactSecretPatterns(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]');
  return out;
}

/** Return a detached display/log copy; never modify trusted configuration or routing data. */
export function redactSensitive(value: unknown, knownSecrets: Iterable<string> = []): unknown {
  const secrets = [...new Set([...knownSecrets, ...sensitiveValues(value)].filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const text = (input: string) => secrets.reduce((result, secret) => result.split(secret).join(REDACTED), input);
  const ancestors = new WeakSet<object>();
  const clone = (item: unknown): unknown => {
    if (typeof item === 'string') return text(item);
    if (!item || typeof item !== 'object') return item;
    if (ancestors.has(item)) return '[Circular]';
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return item.map(clone);
      return Object.fromEntries(Object.entries(item).map(([key, child]) => [
        text(key), isSensitiveKey(key) ? REDACTED : clone(child),
      ]));
    } finally { ancestors.delete(item); }
  };
  return clone(value);
}

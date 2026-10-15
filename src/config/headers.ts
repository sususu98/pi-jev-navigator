import { validateHeaderName, validateHeaderValue } from 'node:http';

// Authentication, framing and transport policy belong to the client, never custom headers.
const RESERVED_HEADERS = new Set([
  'authorization', 'content-type', 'user-agent', 'host', 'content-length',
  'connection', 'transfer-encoding', 'proxy-authorization', 'proxy-authenticate',
  'cookie', 'cookie2', 'set-cookie', 'upgrade', 'keep-alive', 'te', 'trailer',
  'expect', 'date', 'dnt', 'permissions-policy', 'via', 'accept-encoding', 'accept-charset', 'origin', 'referer',
  'access-control-request-headers', 'access-control-request-method',
]);

/** Validate atomically, without putting header names or values in diagnostics. */
export function isValidCustomHeaders(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const names = new Set<string>();
  for (const [name, content] of Object.entries(value)) {
    const lower = name.toLowerCase();
    if (typeof content !== 'string' || RESERVED_HEADERS.has(lower) ||
        lower.startsWith('proxy-') || lower.startsWith('sec-') || names.has(lower)) return false;
    try {
      validateHeaderName(name);
      validateHeaderValue(name, content);
    } catch { return false; }
    names.add(lower);
  }
  return true;
}


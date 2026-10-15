import type { JevNavigatorConfig } from '../types.js';

export const DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

/** Base URLs cannot carry credentials, query parameters or fragments. */
export function endpointFromBaseUrl(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('Invalid Jev baseUrl'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid Jev baseUrl');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = !pathname ? '/v1/systemone'
    : pathname.endsWith('/systemone') ? pathname : `${pathname}/systemone`;
  return url.toString();
}

export function resolveConnectionEndpoint(config: Pick<JevNavigatorConfig, 'endpoint' | 'baseUrl'>): string {
  return config.endpoint || (config.baseUrl ? endpointFromBaseUrl(config.baseUrl) : DEFAULT_ENDPOINT);
}

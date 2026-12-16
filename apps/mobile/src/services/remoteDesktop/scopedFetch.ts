import { fetch as expoFetch } from 'expo/fetch';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * expo/fetch enforces redirect:'error' and credentials:'omit' in its native
 * Android implementation, unlike relying on compatibility fetch options.
 * Bound the complete signaling body, not just the time to response headers.
 */
export async function scopedViewerFetch(url: string, options: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (options.signal?.aborted) throw new Error('Remote operation was cancelled.');
  options.signal?.addEventListener('abort', forward);
  const timer = setTimeout(forward, timeoutMs);
  try {
    const response = await expoFetch(url, {
      method: options.method,
      headers: options.headers,
      body: typeof options.body === 'string' ? options.body : undefined,
      signal: controller.signal,
      redirect: 'error',
      credentials: 'omit',
    });
    if (response.url && new URL(response.url).origin !== new URL(url).origin) {
      throw new Error('Unexpected signaling response origin.');
    }
    const size = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(size) && size > MAX_RESPONSE_BYTES) throw new Error('Viewer response is too large.');
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            controller.abort();
            throw new Error('Viewer response is too large.');
          }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const body = new TextDecoder().decode(bytes);
    const headers = new Headers();
    const retry = response.headers.get('Retry-After');
    if (retry) headers.set('Retry-After', retry);
    return new Response([204, 205, 304].includes(response.status) ? null : body, { status: response.status, headers });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', forward);
  }
}

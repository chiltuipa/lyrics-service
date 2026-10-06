/**
 * How a provider reaches the network: the real thing in production,
 * recorded answers in the tests.
 */

export interface Reply {
  status: number;
  /** The wait the server asked for, from `Retry-After`. */
  retryAfterMs?: number;
  body: string;
}

export interface Http {
  /** Rejects on a transport failure or when the signal fires. */
  get(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Reply>;
}

/** The largest answer read: a search of twenty songs with their lyrics. */
const MAX_BODY = 4 * 1024 * 1024;

/** `Retry-After` as milliseconds: a number of seconds or an HTTP date. */
export function retryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) {
    return undefined;
  }
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    return Number(text) * 1_000;
  }
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(date - now, 0);
}

/** A URL with its query, every value encoded. */
export function withQuery(base: string, query: Array<[string, string]>): string {
  const url = new URL(base);
  for (const [key, value] of query) {
    url.searchParams.append(key, value);
  }
  return url.toString();
}

/** HTTPS through the runtime's `fetch`, with a budget of bytes per answer. */
export const net: Http = {
  async get(url, headers, signal) {
    const response = await fetch(url, { headers, signal, redirect: 'follow' });
    const wait = retryAfter(response.headers.get('Retry-After'));
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > MAX_BODY) {
          await reader.cancel();
          throw new Error('the answer is larger than this service reads');
        }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    const body = new TextDecoder().decode(bytes);
    return wait === undefined ? { status: response.status, body } : { status: response.status, retryAfterMs: wait, body };
  }
};

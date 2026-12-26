/**
 * The service as a Cloudflare Worker, at lyrics.chilpa.app.
 *
 * Everything here is the runtime's: the D1 database behind the cache, the
 * secrets, the client's address and the work allowed to outlive a response.
 * The service itself is `handle`.
 */

import { handle, json } from './api/handler.ts';
import type { Service } from './api/handler.ts';
import { MemoryCache } from './cache/memory.ts';
import { SqlCache, d1, d1Size } from './cache/sql.ts';
import { SqlRejections } from './cache/rejections.ts';
import { build } from './service.ts';
import { SqlTranslations } from './translate/store.ts';
import { MemoryBudget, SqlBudget, callsPerDay } from './translate/budget.ts';
import { REFUSAL, signedBy, unsignedAnswered, withTime } from './signature.ts';

export interface Env {
  /** The cache. Without the binding, the cache lives in memory. */
  CACHE?: D1Database;
  /** Set with `wrangler secret put MUSIXMATCH_API_KEY`. */
  MUSIXMATCH_API_KEY?: string;
  /** Providers left out, by id: `DISABLED_PROVIDERS = "netease qq"`. */
  DISABLED_PROVIDERS?: string;
  /** Set with `wrangler secret put ANTHROPIC_API_KEY`. Without it, nothing is translated. */
  ANTHROPIC_API_KEY?: string;
  /** The workspace the key acts in, for a key not scoped to one. */
  ANTHROPIC_WORKSPACE_ID?: string;
  /** `TRANSLATOR = "off"` leaves translating out entirely. */
  TRANSLATOR?: string;
  /** The model that translates, when not the default. */
  TRANSLATION_MODEL?: string;
  /** Calls a day to the model, translating and romanizing together; 2,000 unless set. */
  TRANSLATOR_CALLS_PER_DAY?: string;
  /** The keys builds sign with, `name:hex` pairs (src/signature.ts). */
  SERVICE_KEYS?: string;
  /** From this ISO date on, a request no key signed is refused; unset, it is answered. */
  UNSIGNED_UNTIL?: string;
}

/** Past this many bytes, the lyrics asked for longest ago are dropped. D1's free plan stops writing at 500 MB. */
const CACHE_MAX_BYTES = 400_000_000;

let service: Service | undefined;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    service ??= build({
      cache: env.CACHE ? new SqlCache(d1(env.CACHE)) : new MemoryCache(),
      ...(env.CACHE ? { rejections: new SqlRejections(d1(env.CACHE)) } : {}),
      musixmatchApiKey: env.MUSIXMATCH_API_KEY,
      disabled: env.DISABLED_PROVIDERS,
      ...(env.CACHE ? { translations: new SqlTranslations(d1(env.CACHE)) } : {}),
      anthropicApiKey: env.ANTHROPIC_API_KEY,
      anthropicWorkspaceId: env.ANTHROPIC_WORKSPACE_ID,
      translator: env.TRANSLATOR,
      translationModel: env.TRANSLATION_MODEL,
      translationBudget: env.CACHE ? new SqlBudget(d1(env.CACHE), callsPerDay(env.TRANSLATOR_CALLS_PER_DAY))
        : new MemoryBudget(callsPerDay(env.TRANSLATOR_CALLS_PER_DAY))
    });
    return withTime(await answer(request, env, ctx, service));
  },

  /** Once a day (`triggers` in wrangler.toml): keeps the cache under its limit. */
  async scheduled(_controller, env): Promise<void> {
    const database = env.CACHE;
    if (!database) {
      return;
    }
    const pruned = await new SqlCache(d1(database)).prune(() => d1Size(database), { maxBytes: CACHE_MAX_BYTES });
    console.log(JSON.stringify({ pruned }));
  }
} satisfies ExportedHandler<Env>;

async function answer(request: Request, env: Env, ctx: ExecutionContext, service: Service): Promise<Response> {
  try {
    const channel = await signedBy(request, env.SERVICE_KEYS);
    if (channel === undefined) {
      // Only what no key signed is logged: how much of it there is, and from what.
      const refused = !unsignedAnswered(env.UNSIGNED_UNTIL);
      console.log(JSON.stringify({ signed: refused ? 'refused' : 'unsigned', path: new URL(request.url).pathname,
        userAgent: request.headers.get('User-Agent') }));
      if (refused) {
        return json(REFUSAL, 403);
      }
    }
    const client = request.headers.get('CF-Connecting-IP') || 'unknown';
    return await handle(request, service, client, work => ctx.waitUntil(work.catch(error => console.error('cache:', error))));
  } catch (error) {
    console.error('Worker error:', error);
    return json({ error: 'Internal server error' }, 500);
  }
}

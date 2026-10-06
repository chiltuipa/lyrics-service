/**
 * The service put together: which providers there are, in what priority,
 * and what each needs. This is the one place that names them.
 */

import type { LyricsCache } from './cache/cache.ts';
import type { Service } from './api/handler.ts';
import { VERSION } from './api/handler.ts';
import { net } from './providers/http.ts';
import type { Http } from './providers/http.ts';
import { Lrclib } from './providers/lrclib/index.ts';
import { Musixmatch } from './providers/musixmatch/index.ts';
import { Resolver } from './resolver/resolver.ts';

export interface Settings {
  cache: LyricsCache;
  /** Musixmatch's key. Without it that provider is listed as unconfigured. */
  musixmatchApiKey?: string | undefined;
  http?: Http;
}

/**
 * Priority breaks a tie between providers whose lyrics are timed equally
 * finely for the same song; identity and timing are decided before it.
 */
export function build(settings: Settings): Service {
  const http = settings.http ?? net;
  const providers = [
    new Lrclib(http, { priority: 1, version: VERSION }),
    new Musixmatch(http, { priority: 2, apiKey: settings.musixmatchApiKey })
  ];
  return { resolver: new Resolver({ providers, cache: settings.cache }) };
}

/**
 * The service put together: which providers there are, in what priority,
 * and what each needs. This is the one place that names them.
 */

import type { LyricsCache } from './cache/cache.ts';
import type { Service } from './api/handler.ts';
import { VERSION } from './api/handler.ts';
import { Amll } from './providers/amll/index.ts';
import { net } from './providers/http.ts';
import type { Http } from './providers/http.ts';
import { Kugou } from './providers/kugou/index.ts';
import { Lrclib } from './providers/lrclib/index.ts';
import { Musixmatch } from './providers/musixmatch/index.ts';
import { Netease } from './providers/netease/index.ts';
import type { Provider } from './providers/provider.ts';
import { QQMusic } from './providers/qq/index.ts';
import { Resolver } from './resolver/resolver.ts';

export interface Settings {
  cache: LyricsCache;
  /** Musixmatch's key. Without it that provider is listed as unconfigured. */
  musixmatchApiKey?: string | undefined;
  /**
   * Ids of providers left out, separated by commas or spaces: for one that
   * does not answer from where this runs. Left out, it is not asked, not
   * listed, and its silence does not turn "none" into a failure.
   */
  disabled?: string | undefined;
  http?: Http;
}

/**
 * Priority breaks a tie between providers whose lyrics are timed equally
 * finely for the same song; identity and timing are decided before it.
 */
export function build(settings: Settings): Service {
  const http = settings.http ?? net;
  const version = VERSION;
  const all: Provider[] = [
    new Lrclib(http, { priority: 1, version }),
    new Musixmatch(http, { priority: 2, apiKey: settings.musixmatchApiKey }),
    new Amll(http, { priority: 3, version }),
    new Netease(http, { priority: 4, version }),
    new QQMusic(http, { priority: 5, version }),
    new Kugou(http, { priority: 6, version })
  ];
  const off = new Set((settings.disabled ?? '').split(/[\s,]+/).filter(Boolean));
  return { resolver: new Resolver({ providers: all.filter(provider => !off.has(provider.id)), cache: settings.cache }) };
}

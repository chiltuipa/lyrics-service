/**
 * The service put together: which providers there are, in what priority,
 * what each needs, and the translator. This is the one place that names
 * them.
 */

import type { LyricsCache } from './cache/cache.ts';
import type { Rejections } from './cache/rejections.ts';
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
import { anthropicClient, anthropicModel } from './translate/anthropic.ts';
import { Claude, PROMPT_VERSION } from './translate/claude.ts';
import { Translation } from './translate/service.ts';
import { MemoryTranslations } from './translate/store.ts';
import type { TranslationStore } from './translate/store.ts';
import { ClaudeRomanizer } from './romanize/claude.ts';
import { Romanization } from './romanize/service.ts';
import { budgeted } from './translate/budget.ts';
import type { Budget } from './translate/budget.ts';

/** The model that translates unless another is named. */
export const DEFAULT_TRANSLATION_MODEL = 'claude-haiku-5-5';

export interface Settings {
  cache: LyricsCache;
  rejections?: Rejections;
  /** Translations already made. Without one, they live in memory. */
  translations?: TranslationStore;
  /** The key of Chilpa's Anthropic organization. Without it the translator is unconfigured. */
  anthropicApiKey?: string | undefined;
  /** The workspace the key acts in, when the key itself is not scoped to one. */
  anthropicWorkspaceId?: string | undefined;
  /** "off" leaves translating out entirely: no endpoint work, nothing in health. */
  translator?: string | undefined;
  /** The id of the model that translates. */
  translationModel?: string | undefined;
  /** How many times a day the model may be asked; without one, it is not counted. */
  translationBudget?: Budget | undefined;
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
  const resolver = new Resolver({ providers: all.filter(provider => !off.has(provider.id)), cache: settings.cache,
    ...(settings.rejections ? { rejections: settings.rejections } : {}) });
  if (settings.translator === 'off') {
    return { resolver };
  }
  const model = settings.translationModel || DEFAULT_TRANSLATION_MODEL;
  const asked = settings.anthropicApiKey
    ? anthropicModel(anthropicClient({ apiKey: settings.anthropicApiKey, workspaceId: settings.anthropicWorkspaceId }), model)
    : undefined;
  const client = asked && settings.translationBudget ? budgeted(asked, settings.translationBudget) : asked;
  const store = settings.translations ?? new MemoryTranslations();
  const translation = new Translation({ translator: new Claude(client, model), store, version: PROMPT_VERSION });
  const romanization = new Romanization({ romanizer: new ClaudeRomanizer(client, model), store, health: translation.health });
  return { resolver, translation, romanization };
}

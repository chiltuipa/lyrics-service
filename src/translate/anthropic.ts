/**
 * A Claude model behind the Anthropic SDK, as the translator sees it.
 *
 * Thinking stays off and the effort low: a song is a few dozen short
 * lines, and the answer is worth more when it is quick. What the API says
 * when it cannot answer becomes the pause the translator is left alone
 * for: a minute for a passing failure, a day when the key or the credit is
 * gone, whatever `Retry-After` says when it is sent.
 */

import Anthropic from '@anthropic-ai/sdk';
import { retryAfter } from '../providers/http.ts';
import { ModelError } from './claude.ts';
import type { Model, Prompt } from './claude.ts';

/** Room for a long song: two hundred lines come back in a few thousand tokens. */
const MAX_TOKENS = 8_192;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3_600_000;

type ClientOptions = NonNullable<ConstructorParameters<typeof Anthropic>[0]>;

/**
 * The SDK's client for Chilpa's key. A key that is not scoped to one
 * workspace must name it on every request, in `anthropic-workspace-id`.
 */
export function anthropicClient(options: { apiKey: string; workspaceId?: string | undefined; fetch?: ClientOptions['fetch'] }): Anthropic {
  return new Anthropic({
    apiKey: options.apiKey,
    ...(options.workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': options.workspaceId } } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {})
  });
}

export function anthropicModel(client: Anthropic, model: string): Model {
  return {
    async complete(prompt: Prompt, signal: AbortSignal) {
      let response: Anthropic.Message;
      try {
        response = await client.messages.create(
          {
            model,
            max_tokens: MAX_TOKENS,
            system: prompt.system,
            messages: prompt.messages,
            thinking: { type: 'disabled' },
            output_config: { effort: 'low' }
          },
          { signal }
        );
      } catch (error) {
        throw pause(error);
      }
      const text = response.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('\n');
      return { text, refused: response.stop_reason === 'refusal' };
    }
  };
}

/** Why the model could not be asked, and for how long not to ask again. */
function pause(error: unknown): ModelError {
  if (error instanceof Anthropic.RateLimitError) {
    return new ModelError(error.message, retryAfter(error.headers.get('retry-after')) ?? MINUTE_MS);
  }
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ModelError(error.message, DAY_MS);
  }
  if (error instanceof Anthropic.BadRequestError) {
    // No credit left is a 400, and it stays that way until the month turns.
    return new ModelError(error.message, /credit/i.test(error.message) ? DAY_MS : 10 * MINUTE_MS);
  }
  if (error instanceof Anthropic.APIError) {
    return new ModelError(error.message, MINUTE_MS);
  }
  return new ModelError(error instanceof Error ? error.message : String(error), MINUTE_MS);
}

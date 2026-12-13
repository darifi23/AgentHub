// Provider adapter registry. Common interface for every adapter:
//   validateKey(apiKey) -> { ok, label }
//   listModels(apiKey)  -> [{ slug, name, contextWindow, maxOutputTokens,
//                              capabilities, inputPricePer1M, outputPricePer1M }]
//   generate(apiKey, { model, messages, temperature, maxTokens })
//                       -> { text, model, finishReason,
//                            usage: { inputTokens, outputTokens }, costUsd }
//   stream(apiKey, params) -> async generator of
//                            { type:'delta', text } then
//                            { type:'done', usage, costUsd, finishReason, model }
// Errors are always ProviderError with a normalized code. fetchImpl is
// injectable for tests; production uses the global fetch.
import { openRouterAdapter, openAiAdapter } from './openai-compatible.js';
import { anthropicAdapter } from './anthropic.js';
import { geminiAdapter } from './gemini.js';

const FACTORIES = {
  openrouter: openRouterAdapter,
  openai: openAiAdapter,
  anthropic: anthropicAdapter,
  'google-gemini': geminiAdapter,
};

export function getAdapter(slug, fetchImpl = globalThis.fetch) {
  const factory = FACTORIES[slug];
  return factory ? factory(fetchImpl) : null;
}

export const SUPPORTED_PROVIDER_SLUGS = Object.keys(FACTORIES);
export { ProviderError, ProviderErrorCode } from './errors.js';

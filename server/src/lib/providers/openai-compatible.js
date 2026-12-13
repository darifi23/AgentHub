// OpenAI-compatible chat completions adapter — used by OpenRouter and
// OpenAI, whose HTTP APIs share this shape. Real documented endpoints:
//   OpenRouter: GET /auth/key, GET /models, POST /chat/completions
//   OpenAI:     GET /models,               POST /chat/completions
import { ProviderError, ProviderErrorCode } from './errors.js';
import { providerFetch, readJsonOrThrow, parseSse, parseSseJson } from './http.js';

const per1M = (perToken) => {
  if (perToken === undefined || perToken === null || perToken === '') return null;
  const n = Number(perToken);
  return Number.isFinite(n) ? n * 1_000_000 : null;
};

function mapOpenRouterModel(m) {
  const inputModalities = m.architecture?.input_modalities || [];
  const supported = m.supported_parameters || [];
  return {
    slug: m.id,
    name: m.name || m.id,
    contextWindow: m.context_length ?? m.top_provider?.context_length ?? null,
    maxOutputTokens: m.top_provider?.max_completion_tokens ?? null,
    capabilities: {
      text: true, streaming: true,
      imageInput: inputModalities.includes('image'),
      audioInput: inputModalities.includes('audio'),
      toolCalling: supported.includes('tools'),
      structuredOutput: supported.includes('response_format') || supported.includes('structured_outputs'),
      source: 'openrouter-catalog',
    },
    inputPricePer1M: per1M(m.pricing?.prompt),
    outputPricePer1M: per1M(m.pricing?.completion),
  };
}

// OpenAI's /models catalog carries no capability or pricing data, so those
// stay honestly unknown (null) instead of being assumed. Only chat-capable
// model families are registered, since the gateway calls chat completions.
const OPENAI_CHAT_PREFIXES = ['gpt-', 'chatgpt-', 'o1', 'o3', 'o4'];
function mapOpenAiModel(m) {
  if (!OPENAI_CHAT_PREFIXES.some((p) => m.id.startsWith(p))) return null;
  if (/(embedding|whisper|tts|dall-e|moderation|audio|realtime|transcribe)/.test(m.id)) return null;
  return {
    slug: m.id,
    name: m.id,
    contextWindow: null,
    maxOutputTokens: null,
    capabilities: {
      text: true, streaming: true,
      imageInput: null, audioInput: null, toolCalling: null, structuredOutput: null,
      source: 'openai-catalog (capabilities/pricing not published by catalog)',
    },
    inputPricePer1M: null,
    outputPricePer1M: null,
  };
}

export function createOpenAiCompatibleAdapter({ slug, baseUrl, validatePath, mapModel, extraHeaders = {} }, fetchImpl = globalThis.fetch) {
  const headers = (apiKey) => ({ Authorization: `Bearer ${apiKey}`, ...extraHeaders });
  const call = (apiKey, path, opts = {}) => providerFetch(fetchImpl, `${baseUrl}${path}`, {
    headers: headers(apiKey), provider: slug, secret: apiKey, ...opts,
  });

  async function listModels(apiKey) {
    const res = await call(apiKey, '/models', { timeoutMs: 20000 });
    const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
    return (data.data || []).map(mapModel).filter(Boolean);
  }

  return {
    slug,
    async validateKey(apiKey) {
      const res = await call(apiKey, validatePath, { timeoutMs: 15000 });
      const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
      return { ok: true, label: data.data?.label ?? null };
    },
    listModels,
    // Real embeddings endpoint (OpenAI + OpenRouter share this shape).
    async embed(apiKey, { model, texts, signal, timeoutMs }) {
      const res = await call(apiKey, '/embeddings', {
        method: 'POST', timeoutMs: timeoutMs ?? 60000, signal,
        body: { model, input: texts },
      });
      const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
      const rows = [...(data.data || [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      if (rows.length !== texts.length || rows.some((r) => !Array.isArray(r.embedding))) {
        throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
          'Provider returned malformed embeddings', { provider: slug, retryable: true });
      }
      return {
        vectors: rows.map((r) => r.embedding),
        model: data.model || model,
        usage: { inputTokens: data.usage?.prompt_tokens ?? null, outputTokens: null },
        costUsd: typeof data.usage?.cost === 'number' ? data.usage.cost : null,
      };
    },
    async generate(apiKey, { model, messages, temperature, maxTokens, signal, timeoutMs }) {
      const res = await call(apiKey, '/chat/completions', {
        method: 'POST', timeoutMs: timeoutMs ?? 60000, signal,
        body: { model, messages, temperature, max_tokens: maxTokens, stream: false },
      });
      const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
      const choice = data.choices?.[0];
      if (!choice) throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
        'Provider returned no choices', { provider: slug, retryable: true });
      const content = choice.message?.content;
      const text = typeof content === 'string' ? content
        : Array.isArray(content) ? content.map((p) => p.text || '').join('') : '';
      return {
        text,
        model: data.model || model,
        finishReason: choice.finish_reason ?? null,
        usage: {
          inputTokens: data.usage?.prompt_tokens ?? null,
          outputTokens: data.usage?.completion_tokens ?? null,
        },
        // OpenRouter reports the actual charged cost; OpenAI does not.
        costUsd: typeof data.usage?.cost === 'number' ? data.usage.cost : null,
      };
    },
    async *stream(apiKey, { model, messages, temperature, maxTokens, signal, timeoutMs }) {
      const res = await call(apiKey, '/chat/completions', {
        method: 'POST', timeoutMs: timeoutMs ?? 120000, signal,
        body: { model, messages, temperature, max_tokens: maxTokens, stream: true,
                stream_options: { include_usage: true } },
      });
      let usage = { inputTokens: null, outputTokens: null };
      let costUsd = null;
      let finishReason = null;
      for await (const frame of parseSse(res, { provider: slug, secret: apiKey })) {
        if (frame.data === '[DONE]') break;
        if (!frame.data) continue;
        const chunk = parseSseJson(frame, { provider: slug });
        if (chunk.error) {
          throw new ProviderError(ProviderErrorCode.UNKNOWN,
            chunk.error.message || 'Provider stream error', { provider: slug });
        }
        const delta = chunk.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) yield { type: 'delta', text: delta };
        if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
        if (chunk.usage) {
          usage = {
            inputTokens: chunk.usage.prompt_tokens ?? null,
            outputTokens: chunk.usage.completion_tokens ?? null,
          };
          if (typeof chunk.usage.cost === 'number') costUsd = chunk.usage.cost;
        }
      }
      yield { type: 'done', usage, costUsd, finishReason, model };
    },
  };
}

export const openRouterAdapter = (fetchImpl) => createOpenAiCompatibleAdapter({
  slug: 'openrouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  validatePath: '/auth/key',
  mapModel: mapOpenRouterModel,
  extraHeaders: { 'X-Title': 'AgentHub' },
}, fetchImpl);

export const openAiAdapter = (fetchImpl) => createOpenAiCompatibleAdapter({
  slug: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  validatePath: '/models',
  mapModel: mapOpenAiModel,
}, fetchImpl);

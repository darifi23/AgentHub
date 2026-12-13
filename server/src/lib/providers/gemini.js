// Google Gemini native adapter. Header auth (x-goog-api-key) so the key
// never appears in a URL. Docs: GET /v1beta/models,
// POST /v1beta/models/{model}:generateContent / :streamGenerateContent?alt=sse
import { ProviderError, ProviderErrorCode } from './errors.js';
import { providerFetch, readJsonOrThrow, parseSse, parseSseJson } from './http.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export function geminiAdapter(fetchImpl = globalThis.fetch) {
  const slug = 'google-gemini';
  const headers = (apiKey) => ({ 'x-goog-api-key': apiKey });
  const call = (apiKey, path, opts = {}) => providerFetch(fetchImpl, `${BASE}${path}`, {
    headers: headers(apiKey), provider: slug, secret: apiKey, ...opts,
  });

  function buildBody(messages, temperature, maxTokens) {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents = messages.filter((m) => m.role !== 'system').map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    return {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents,
      generationConfig: {
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
      },
    };
  }

  function extract(data) {
    const candidate = data.candidates?.[0];
    const text = (candidate?.content?.parts || []).map((p) => p.text || '').join('');
    return {
      text,
      finishReason: candidate?.finishReason ?? null,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? null,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? null,
      },
    };
  }

  async function listModels(apiKey) {
    const res = await call(apiKey, '/models?pageSize=1000', { timeoutMs: 20000 });
    const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
    return (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => ({
        slug: m.name.replace(/^models\//, ''),
        name: m.displayName || m.name.replace(/^models\//, ''),
        contextWindow: m.inputTokenLimit ?? null,
        maxOutputTokens: m.outputTokenLimit ?? null,
        capabilities: {
          text: true, streaming: true,
          imageInput: null, audioInput: null, toolCalling: null, structuredOutput: null,
          source: 'gemini-catalog (pricing not published by catalog)',
        },
        inputPricePer1M: null,
        outputPricePer1M: null,
      }));
  }

  return {
    slug,
    async validateKey(apiKey) {
      await listModels(apiKey);
      return { ok: true, label: null };
    },
    listModels,
    // Real Gemini batch embeddings. Usage is not reported by this
    // endpoint, so tokens stay null (unknown, never invented).
    async embed(apiKey, { model, texts, signal, timeoutMs }) {
      const res = await call(apiKey, `/models/${encodeURIComponent(model)}:batchEmbedContents`, {
        method: 'POST', timeoutMs: timeoutMs ?? 60000, signal,
        body: { requests: texts.map((text) => ({
          model: `models/${model}`, content: { parts: [{ text }] },
        })) },
      });
      const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
      const vectors = (data.embeddings || []).map((e) => e.values);
      if (vectors.length !== texts.length || vectors.some((v) => !Array.isArray(v))) {
        throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
          'Gemini returned malformed embeddings', { provider: slug, retryable: true });
      }
      return { vectors, model, usage: { inputTokens: null, outputTokens: null }, costUsd: null };
    },
    async generate(apiKey, { model, messages, temperature, maxTokens, signal, timeoutMs }) {
      const res = await call(apiKey, `/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', timeoutMs: timeoutMs ?? 60000, signal, body: buildBody(messages, temperature, maxTokens),
      });
      const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
      if (!data.candidates?.length && data.promptFeedback?.blockReason) {
        throw new ProviderError(ProviderErrorCode.UNKNOWN,
          `Gemini blocked the prompt: ${data.promptFeedback.blockReason}`, { provider: slug });
      }
      return { ...extract(data), model, costUsd: null };
    },
    async *stream(apiKey, { model, messages, temperature, maxTokens, signal, timeoutMs }) {
      const res = await call(apiKey, `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: 'POST', timeoutMs: timeoutMs ?? 120000, signal, body: buildBody(messages, temperature, maxTokens),
      });
      let usage = { inputTokens: null, outputTokens: null };
      let finishReason = null;
      for await (const frame of parseSse(res, { provider: slug, secret: apiKey })) {
        if (!frame.data) continue;
        const chunk = parseSseJson(frame, { provider: slug });
        const part = extract(chunk);
        if (part.text) yield { type: 'delta', text: part.text };
        if (part.finishReason) finishReason = part.finishReason;
        if (part.usage.inputTokens !== null) usage.inputTokens = part.usage.inputTokens;
        if (part.usage.outputTokens !== null) usage.outputTokens = part.usage.outputTokens;
      }
      yield { type: 'done', usage, costUsd: null, finishReason, model };
    },
  };
}

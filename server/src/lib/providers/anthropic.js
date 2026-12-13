// Anthropic Claude native adapter.
// Docs: GET /v1/models, POST /v1/messages (stream: SSE message events).
import { ProviderError, ProviderErrorCode, normalizeHttpError } from './errors.js';
import { providerFetch, readJsonOrThrow, parseSse, parseSseJson } from './http.js';

const BASE = 'https://api.anthropic.com/v1';

export function anthropicAdapter(fetchImpl = globalThis.fetch) {
  const slug = 'anthropic';
  const headers = (apiKey) => ({
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  });
  const call = (apiKey, path, opts = {}) => providerFetch(fetchImpl, `${BASE}${path}`, {
    headers: headers(apiKey), provider: slug, secret: apiKey, ...opts,
  });

  function splitMessages(messages) {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const rest = messages.filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
    return { system: system || undefined, messages: rest };
  }

  async function listModels(apiKey) {
    const res = await call(apiKey, '/models?limit=100', { timeoutMs: 20000 });
    const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
    return (data.data || []).map((m) => ({
      slug: m.id,
      name: m.display_name || m.id,
      contextWindow: m.max_input_tokens ?? null,
      maxOutputTokens: m.max_tokens ?? null,
      capabilities: {
        text: true, streaming: true,
        imageInput: m.capabilities?.image_input?.supported ?? null,
        audioInput: null,
        toolCalling: m.capabilities?.tool_use?.supported ?? null,
        structuredOutput: m.capabilities?.structured_outputs?.supported ?? null,
        source: 'anthropic-catalog (pricing not published by catalog)',
      },
      inputPricePer1M: null,
      outputPricePer1M: null,
    }));
  }

  return {
    slug,
    async validateKey(apiKey) {
      // Listing models requires a valid key and costs nothing.
      await listModels(apiKey);
      return { ok: true, label: null };
    },
    listModels,
    async generate(apiKey, { model, messages, temperature, maxTokens, signal, timeoutMs }) {
      const { system, messages: msgs } = splitMessages(messages);
      const res = await call(apiKey, '/messages', {
        method: 'POST', timeoutMs: timeoutMs ?? 60000, signal,
        body: { model, system, messages: msgs, temperature, max_tokens: maxTokens ?? 1024 },
      });
      const data = await readJsonOrThrow(res, { provider: slug, secret: apiKey });
      const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      return {
        text,
        model: data.model || model,
        finishReason: data.stop_reason ?? null,
        usage: {
          inputTokens: data.usage?.input_tokens ?? null,
          outputTokens: data.usage?.output_tokens ?? null,
        },
        costUsd: null,
      };
    },
    async *stream(apiKey, { model, messages, temperature, maxTokens, signal, timeoutMs }) {
      const { system, messages: msgs } = splitMessages(messages);
      const res = await call(apiKey, '/messages', {
        method: 'POST', timeoutMs: timeoutMs ?? 120000, signal,
        body: { model, system, messages: msgs, temperature, max_tokens: maxTokens ?? 1024, stream: true },
      });
      let usage = { inputTokens: null, outputTokens: null };
      let finishReason = null;
      for await (const frame of parseSse(res, { provider: slug, secret: apiKey })) {
        if (!frame.data) continue;
        const event = parseSseJson(frame, { provider: slug });
        if (event.type === 'error') {
          throw normalizeHttpError(502, event, { provider: slug, secret: apiKey });
        }
        if (event.type === 'message_start' && event.message?.usage) {
          usage.inputTokens = event.message.usage.input_tokens ?? null;
          usage.outputTokens = event.message.usage.output_tokens ?? usage.outputTokens;
        } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          if (event.delta.text) yield { type: 'delta', text: event.delta.text };
        } else if (event.type === 'message_delta') {
          if (event.usage?.output_tokens !== undefined) usage.outputTokens = event.usage.output_tokens;
          if (event.delta?.stop_reason) finishReason = event.delta.stop_reason;
        }
      }
      yield { type: 'done', usage, costUsd: null, finishReason, model };
    },
  };
}

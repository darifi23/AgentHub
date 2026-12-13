// Shared HTTP helpers for provider adapters: timeouts, JSON error
// normalization, and Server-Sent Events parsing. fetch is injectable so
// tests can verify request/response handling without a live provider key.
import { ProviderError, ProviderErrorCode, normalizeHttpError } from './errors.js';

export async function providerFetch(fetchImpl, url, {
  method = 'GET', headers = {}, body = undefined, timeoutMs = 30000, provider, secret,
  signal = undefined,
} = {}) {
  const controller = new AbortController();
  // External cancellation (orchestration cancel/timeout) aborts the same
  // fetch; the caller classifies why via its own flags.
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  // Timer stays armed through body consumption (callers read the
  // body after we return), so a slow-drip response still times out.
  // unref: never holds the process open by itself.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const timedOut = err?.name === 'AbortError';
    throw new ProviderError(
      ProviderErrorCode.PROVIDER_DOWN,
      timedOut ? `Provider request timed out after ${timeoutMs}ms`
               : `Could not reach provider: ${err?.message || 'network error'}`,
      { provider, retryable: true });
  }
}

const MAX_PROVIDER_BODY = 10 * 1024 * 1024;
async function readTextCapped(res, provider) {
  if (!res.body?.getReader) return res.text().catch(() => '');
  const reader = res.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_PROVIDER_BODY) {
      await reader.cancel().catch(() => {});
      throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
        'Provider response exceeded 10MB cap', { provider, retryable: true });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export async function readJsonOrThrow(res, { provider, secret } = {}) {
  const text = await readTextCapped(res, provider).catch((e) => {
    if (e instanceof ProviderError) throw e;
    return '';
  });
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  if (!res.ok) throw normalizeHttpError(res.status, data ?? { message: text }, { provider, secret });
  if (data === null) {
    throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
      'Provider returned an empty or non-JSON response', { provider, status: res.status, retryable: true });
  }
  return data;
}

// Yields { event, data } for each SSE frame. Handles chunked delivery,
// CRLF, multi-line data fields, and comment lines.
export async function* parseSse(res, { provider, secret } = {}) {
  if (!res.ok) {
    const text = await readTextCapped(res, provider).catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    throw normalizeHttpError(res.status, data ?? { message: text }, { provider, secret });
  }
  if (!res.body) {
    throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
      'Provider returned no stream body', { provider, retryable: true });
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames = [];
  const drain = (flush = false) => {
    let idx;
    while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + buffer.match(/\r?\n\r?\n/)[0].length);
      frames.push(raw);
    }
    if (flush && buffer.trim()) { frames.push(buffer); buffer = ''; }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.length > 1024 * 1024) {
      await reader.cancel().catch(() => {});
      throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
        'Provider stream frame exceeded 1MB cap', { provider, retryable: true });
    }
    drain();
    while (frames.length) yield parseFrame(frames.shift());
  }
  buffer += decoder.decode();
  drain(true);
  while (frames.length) yield parseFrame(frames.shift());
}

function parseFrame(raw) {
  let event = 'message';
  const dataLines = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  return { event, data: dataLines.join('\n') };
}

export function parseSseJson(frame, { provider } = {}) {
  try { return JSON.parse(frame.data); } catch {
    throw new ProviderError(ProviderErrorCode.PROVIDER_DOWN,
      'Provider sent a malformed stream chunk', { provider, retryable: true });
  }
}

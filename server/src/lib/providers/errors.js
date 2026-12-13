// Normalized provider errors. Every adapter maps provider-specific HTTP
// failures onto these codes so the gateway/UI never depend on raw shapes.
export const ProviderErrorCode = {
  AUTH: 'AUTH',
  RATE_LIMIT: 'RATE_LIMIT',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  CONTEXT_LENGTH: 'CONTEXT_LENGTH',
  PROVIDER_DOWN: 'PROVIDER_DOWN',
  UNKNOWN: 'UNKNOWN',
};

const HTTP_STATUS = {
  AUTH: 422,
  RATE_LIMIT: 429,
  MODEL_NOT_FOUND: 404,
  CONTEXT_LENGTH: 422,
  PROVIDER_DOWN: 502,
  UNKNOWN: 502,
};

export class ProviderError extends Error {
  constructor(code, message, { provider = null, status = null, retryable = false } = {}) {
    super(message);
    this.code = code;
    this.provider = provider;
    this.providerStatus = status;
    this.httpStatus = HTTP_STATUS[code] ?? 502;
    this.retryable = retryable;
  }
}

function scrub(text, secret) {
  let out = String(text || '');
  if (secret && out.includes(secret)) out = out.split(secret).join('[redacted]');
  return out.slice(0, 500);
}

export function extractProviderMessage(body) {
  if (!body || typeof body !== 'object') return null;
  return body.error?.message || body.error?.error?.message ||
    (typeof body.error === 'string' ? body.error : null) ||
    body.message || body.detail || null;
}

export function normalizeHttpError(status, body, { provider, secret } = {}) {
  const raw = extractProviderMessage(body) || `Provider returned HTTP ${status}`;
  const message = scrub(raw, secret);
  const lower = message.toLowerCase();
  let code = ProviderErrorCode.UNKNOWN;
  if (status === 401 || status === 403) code = ProviderErrorCode.AUTH;
  else if (status === 429) code = ProviderErrorCode.RATE_LIMIT;
  else if (status === 404) code = ProviderErrorCode.MODEL_NOT_FOUND;
  else if (status === 400 && /(context|token|too long|maximum.*length|exceed)/.test(lower)) {
    code = ProviderErrorCode.CONTEXT_LENGTH;
  } else if (status >= 500) code = ProviderErrorCode.PROVIDER_DOWN;
  else if (/(invalid.*(api.?key|key)|unauthorized|authentication)/.test(lower)) code = ProviderErrorCode.AUTH;
  else if (/(rate.?limit|quota|too many requests)/.test(lower)) code = ProviderErrorCode.RATE_LIMIT;
  else if (/(model.*(not found|does not exist|unknown)|unknown model)/.test(lower)) code = ProviderErrorCode.MODEL_NOT_FOUND;
  return new ProviderError(code, message, {
    provider, status,
    retryable: code === ProviderErrorCode.RATE_LIMIT || code === ProviderErrorCode.PROVIDER_DOWN,
  });
}

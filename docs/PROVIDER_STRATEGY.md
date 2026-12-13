# AI Provider Strategy

BYOK only — AgentHub never pays for or bundles provider keys. Order:
OpenRouter first (one key, many models — best for a low-budget start),
then OpenAI, Anthropic, Google Gemini native adapters. Prepared later:
DeepSeek, Mistral, Groq, Together, Hugging Face, Ollama (local), xAI.

Adapter interface (server-side): `validateKey`, `listModels`, `generate`,
`stream`; normalized errors (`AUTH/RATE_LIMIT/MODEL_NOT_FOUND/
CONTEXT_LENGTH/PROVIDER_DOWN/UNKNOWN`); normalized usage
(`inputTokens/outputTokens` or null). Model capabilities (text, image,
audio, tools, structured output, streaming, context, max output) live in
the registry and are refreshed from the provider catalog on connect —
never assumed. Pricing likewise; unknown price ⇒ cost `null`, UI "unknown".

Phase 2 state (2026-12-13): all four adapters implemented as real HTTP
clients (OpenRouter `/auth/key` + `/models` + `/chat/completions`; OpenAI
`/models` + `/chat/completions`; Anthropic `/v1/models` + `/v1/messages`;
Gemini header-auth `/v1beta/models` + `:generateContent` /
`:streamGenerateContent?alt=sse`). Connect validates the key live first —
on failure nothing is stored; on success the key is stored AES-256-GCM
encrypted (ENCRYPTION_KEY server env, AAD = org:provider), only a masked
hint is ever returned, and the catalog is refreshed (models the provider
no longer lists are disabled). Pricing/capabilities come from the catalog
where published (OpenRouter); where a catalog publishes neither (OpenAI,
Anthropic, Gemini) they stay unknown and cost is `null`, except
OpenRouter's provider-reported per-call cost. Tests use injected mocked
fetch; a live call is unverified until Waha connects his own key (free
tiers exist, e.g. OpenRouter/Gemini) in the UI — never into chat.

// Shared 429 handler: API clients always get the JSON error shape,
// never express-rate-limit's default plain text.
export const rateLimitHandler = (req, res) => res.status(429).json({
  error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait and try again.' },
});

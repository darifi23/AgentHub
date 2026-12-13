# Billing — preparation only (Phase 8)

## Current state (honest)

- **No payment provider is connected. Nothing can be purchased and
  no charges are made.** There is no Stripe account, no API keys, no
  checkout, and no webhook that trusts external events.
- Plans FREE / PRO / TEAM exist as a catalog in
  `server/src/lib/plans.js` with **planned** prices ($0 / $19 / $49
  per month, `purchasable: false`). Limits are enforced for real
  (members, agents, teams, workflows, documents + storage bytes,
  monthly AI calls, monthly tokens, monthly executions + workflow
  runs; calendar-month UTC counters from real records).
- Plan changes today are **manual/trial only**: the organization
  OWNER can switch plan in Settings → Plan & Usage; the change is
  labeled `manual`/`trial`, audit-logged, and involves no payment.
  Downgrades that would put the org over the target plan's limits
  are blocked with the over-limit list; data is never deleted.
- Disabled endpoints return an honest error instead of a fake flow:
  `POST /api/v1/billing/checkout`, `POST /api/v1/billing/portal`
  and `POST /api/v1/billing/webhook` → `501 BILLING_NOT_CONNECTED`.
  `GET /api/v1/billing` reports `billingConnected: false`.

## Subscription model (already in the schema)

`Subscription` (one per organization) carries the lifecycle fields a
real provider integration will fill in:

- `plan` (FREE/PRO/TEAM), `status`
  (`active | trialing | past_due | canceled | incomplete`),
  `planSource` (`manual | trial | stripe` later)
- `billingProvider`, `externalCustomerId`,
  `externalSubscriptionId` — **nullable, null until billing exists**
- `currentPeriodStart`, `currentPeriodEnd`, `trialEndsAt`,
  `cancelAtPeriodEnd`

## Stripe integration plan (future phase, needs Waha approval)

1. Create the Stripe account and products/prices matching the plan
   catalog (confirm prices, currency, and whether prices are
   tax-inclusive). Verify Stripe availability/payouts for the
   business location before committing — do not assume.
2. Server: add Stripe SDK; `POST /billing/checkout` creates a
   Checkout Session for the OWNER's organization (customer created
   once, `externalCustomerId` stored); `POST /billing/portal`
   creates a Customer Portal session.
3. Webhook `POST /billing/webhook`: verify the Stripe signature
   over the raw body with the webhook secret, handle
   `checkout.session.completed`,
   `customer.subscription.created/updated/deleted`,
   `invoice.paid`, `invoice.payment_failed` idempotently (store
   processed event ids), map subscription status/period onto the
   `Subscription` row, set `planSource: 'stripe'`.
4. Plan changes/downgrades go through Stripe (proration policy to
   decide); the existing over-limit downgrade guard stays as a
   safety check. Past-due/canceled states need a grace policy
   (e.g. read-only after N days) — decide before launch.
5. Taxes (Stripe Tax or manual), invoices/receipts, refund and
   cancellation policy, terms of service and privacy policy pages.
6. Test end-to-end in Stripe test mode (test cards, webhook
   forwarding, failure/dunning paths) before any live key exists.
7. Secrets: Stripe secret key and webhook secret go into server
   environment / secure settings only — never chat, never the repo,
   never browser code. Only the publishable key may reach the
   client.

## What Waha must approve/provide later

- Approval to connect a real payment provider at all, and which one
  (Stripe assumed above; alternatives if Stripe is unavailable for
  the business).
- The Stripe account (created by Waha), business/tax details, and
  payout bank account — entered by Waha in Stripe, never in chat.
- Final plan prices and currency, trial length, refund/cancel
  policy, and grace period for failed payments.
- Live keys entered into secure server settings by Waha (test keys
  first); approval before switching from test mode to live charges.

Until then: manual/trial plans only, upgrade buttons disabled with
"billing not connected yet", and every billing endpoint answers
501 honestly.

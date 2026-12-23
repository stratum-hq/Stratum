---
"@stratum-hq/react": patch
---

`WebhookEditor` can create webhooks. It has a field for the signing secret and a button that generates one, and `createWebhook` from `useWebhooks` takes the secret as its third argument. Before, the request had no secret, so the control plane refused every one with a 400 error.

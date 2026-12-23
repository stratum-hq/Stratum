---
"@stratum-hq/lib": patch
---

Failed webhook deliveries are retried when they are due. Earlier releases retried them only when another event was emitted. The new `processWebhookDeliveries` method also delivers what a stopped process left due.

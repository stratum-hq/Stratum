---
"@stratum-hq/lib": patch
---

`recordUsage` throws a `ValidationError` for invalid input, as the other methods do. Earlier releases threw a `ZodError`.

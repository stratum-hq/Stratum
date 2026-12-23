---
"@stratum-hq/lib": patch
"@stratum-hq/control-plane": patch
---

`setConfig` throws a `ValidationError` when the input has no `value`, and `PUT /api/v1/tenants/:id/config/:key` answers 400. Earlier releases answered 500.

---
"@stratum-hq/lib": patch
"@stratum-hq/core": patch
---

`deleteRegion` throws `RegionInUseError` when a tenant in any status uses the region, and the message no longer says that only active tenants block the delete. Earlier releases returned a raw database error for a suspended, archived or pending tenant.

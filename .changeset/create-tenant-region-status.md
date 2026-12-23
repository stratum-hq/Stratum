---
"@stratum-hq/lib": patch
"@stratum-hq/core": patch
---

`createTenant` and `batchCreateTenants` refuse a region that is not active, also when a child inherits it from its parent. Name another region in `region_id` to add a child below a tenant in a draining region. Earlier releases created the tenant in the draining or inactive region.

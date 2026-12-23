---
"@stratum-hq/lib": patch
"@stratum-hq/core": patch
"@stratum-hq/control-plane": patch
---

`createPermission` throws `PermissionAlreadyExistsError` for a key that the tenant already has a policy for, and `createRegion` throws `RegionAlreadyExistsError` for a slug that is taken. The control plane answers 409. Earlier releases passed on the raw database error, and the control plane answered 500.

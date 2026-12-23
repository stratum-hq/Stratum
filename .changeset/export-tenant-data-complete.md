---
"@stratum-hq/lib": patch
---

`exportTenantData` also returns usage events, ABAC policies, roles and principal roles. A sensitive config value comes back as `null` with `masked: true`. Earlier releases left out these four categories and returned sensitive values as ciphertext.

---
"@stratum-hq/lib": patch
---

`computeDrift` and `batchComputeDrift` report a key that a tenant between the two overrode as an override. Earlier releases reported it as `ok`, with two different values.

---
"@stratum-hq/lib": patch
---

`queryAuditLogs` with a `cursor` returns every entry once and in order. Earlier releases compared random IDs, so pages skipped and repeated entries.

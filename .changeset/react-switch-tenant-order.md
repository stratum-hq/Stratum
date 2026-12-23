---
"@stratum-hq/react": patch
---

`StratumProvider` always ends on the tenant that was selected last, and `loading` and `error` belong to that selection. When a user selected two tenants quickly and the response for the first one arrived last, the provider ended on the first tenant.

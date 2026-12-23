---
"@stratum-hq/db-adapters": patch
---

`$transaction` on a `prismaWithTenant` client is one transaction, in the callback form and the array form. Earlier releases committed each operation on its own, so writes survived a rollback.

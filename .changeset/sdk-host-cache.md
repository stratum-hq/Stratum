---
"@stratum-hq/sdk": minor
---

`hostResolver` now keeps the answer for a host in a cache, by default for up to 60 seconds for a known host and for up to 5 seconds for an unknown host. Requests for one host at the same time share one call. A removed or moved domain can select its old tenant until the entry expires. The option `cache` changes or disables the cache. `StratumClient` has the new read-only property `contextCacheTtlMs`.

Validate the `apiKey` option in the constructor of `StratumClient`: it throws a `TypeError` for a value that the `Headers` class of the runtime refuses.

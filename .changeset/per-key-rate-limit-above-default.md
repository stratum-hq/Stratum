---
"@stratum-hq/control-plane": patch
---

A key with a `rate_limit_max` above `RATE_LIMIT_MAX` gets that limit from a single IP address. Earlier releases stopped it at `RATE_LIMIT_MAX`. The new `TRUST_PROXY` setting, off by default, makes the IP limit and the audit log use the client address behind a reverse proxy.

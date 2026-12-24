---
"@stratum-hq/lib": major
"@stratum-hq/control-plane": major
---

`purgeTenant` throws `TenantNotFoundError` when no tenant has the ID, and
changes nothing. The control plane answers such a purge with 404. Before, both
reported success.

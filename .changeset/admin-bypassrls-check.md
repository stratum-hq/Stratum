---
"@stratum-hq/lib": patch
---

The role check reports an `adminPool` login that has `BYPASSRLS` but is not a member of the control role, with the grant to run. Earlier releases accepted such a login, and then every `moveTenant` failed.

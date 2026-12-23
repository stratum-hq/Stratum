---
"@stratum-hq/lib": patch
---

The `consent.revoked` audit entry names the subject and the purpose, and it is written only when a consent was revoked. Earlier releases left out the subject and also wrote an entry when `revokeConsent` returned `false`.

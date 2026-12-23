---
"@stratum-hq/create": patch
---

Generated MySQL projects can log in to their local MySQL 8 server again. `mysql2` 3.26 stopped fetching the server's public key without TLS, so `npm run tenant:provision` and the first query of a new project failed. The local URLs in `.env.example` now allow it. The generated code does not, so a connection to any other server still needs TLS or a trusted key.

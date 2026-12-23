---
"@stratum-hq/create": patch
---

Projects with a leading digit, a reserved word or a long name get a database setup that starts. The generated SQL quotes the database and user names, a name that the server does not accept, such as `2024-app`, gets the prefix `app_`, and a long name is shortened. Before, `docker compose up` failed for such projects.

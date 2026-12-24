---
"@stratum-hq/cli": minor
---

`stratum scaffold docker`: the application login `stratum_app` no longer creates or owns tables.

- `stratum-init-db.sql` no longer creates the schema `stratum_app`. The bootstrap superuser `stratum` creates the tables of your application, and default privileges give `stratum_app` `SELECT`, `INSERT`, `UPDATE` and `DELETE` on them, and use of their sequences.
- Run your migrations with `DATABASE_SUPERUSER_URL`, not with `DATABASE_URL`. `stratum scaffold env` and `stratum init` write that variable as a comment.

An existing database volume does not change. To start with the new setup, use a new volume.

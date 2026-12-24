---
"@stratum-hq/db-adapters": major
"@stratum-hq/cli": minor
---

The Prisma adapters support Prisma 7 only. Upgrade a Prisma 5 or 6 project to
Prisma 7 first.

- The third argument of `SchemaPrismaAdapter` and `DatabasePrismaAdapter` is now
  required, with the `driverAdapter` option. The form with only a datasource URL,
  and the number of clients as the third argument, do not exist. Use
  `{ driverAdapter: PrismaPg, maxClients }`.
- A client without `$extends`, such as a Prisma 8 client, gets an error that
  names Prisma 7, before any query.
- `stratum init` and `stratum scaffold prisma` write a Prisma 7 client, and name
  major version 7 in the install commands.
- The install commands of `stratum init` and `stratum scaffold prisma` name each
  package that the written files import.

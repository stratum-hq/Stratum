---
"@stratum-hq/db-adapters": major
"@stratum-hq/cli": minor
---

The Prisma adapters support Prisma 7 only. Upgrade a Prisma 5 or 6 project to
Prisma 7 first.

- The last argument of `SchemaPrismaAdapter` and `DatabasePrismaAdapter` is now a
  required options object, with the `driverAdapter` option. The form with only a
  datasource URL, and a number of clients as the last argument, do not exist. Use
  `{ driverAdapter: PrismaPg, maxClients }`.
- The tenant clients of `SchemaPrismaAdapter` set `search_path`, so raw SQL uses
  the tenant schema. The tenant clients of `DatabasePrismaAdapter` do the same
  when the URL has a `schema` parameter.
- A client without `$extends`, such as a Prisma 8 client, gets an error that
  names Prisma 7, before any query.
- `stratum init` and `stratum scaffold prisma` write a Prisma 7 client, and name
  major version 7 in the install commands.
- The install commands of `stratum init` and `stratum scaffold prisma` name each
  package that the written files import.
- In a Next.js project, the two commands write the import of the Prisma client
  without `.js`.
- In a project on a Prisma major version other than 7, `stratum init` links the
  page to follow and names no Prisma package in the install commands.

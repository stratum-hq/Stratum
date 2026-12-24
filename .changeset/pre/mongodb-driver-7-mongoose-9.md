---
"@stratum-hq/mongodb": minor
"@stratum-hq/create": patch
---

`@stratum-hq/mongodb` accepts only `mongodb` `^7.0.0` and `mongoose` `^9.0.0`. Upgrade the MongoDB driver 6 to 7 and Mongoose 8 to 9 together with this release. With the driver 7 and Mongoose 9, the package behaves as before.

`@stratum-hq/create` generates MongoDB projects with the `mongo:8` image. An existing project keeps its `docker-compose.yml`.

The `docker-compose.yml` of this repository also uses `mongo:8`. A `mongodata` volume that `mongo:7` made does not open: the server exits with `UPGRADE PROBLEM: Found an invalid featureCompatibilityVersion document`. If you do not need the test data, remove the volume. If you need it, do these steps:

1. Set the image to `mongo:8.0` and start the server.
2. Run `docker compose --profile test exec mongodb mongosh --eval 'db.adminCommand({ setFeatureCompatibilityVersion: "8.0", confirm: true })'`.
3. Stop the server, set the image back to `mongo:8` and start it.

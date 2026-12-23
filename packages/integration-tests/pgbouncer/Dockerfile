# PgBouncer for pooler-isolation.integration.test.ts. The package comes from the
# apt repository of the PostgreSQL project, which the official postgres image
# already has. The test fails below PgBouncer 1.26.2.
FROM postgres:18-bookworm@sha256:d010eedf02d9fddccef1645e12d6ea4154b2b412606e130bc2149740613fcbc0
RUN apt-get update \
 && apt-get install -y --no-install-recommends pgbouncer \
 && rm -rf /var/lib/apt/lists/*
COPY pgbouncer.ini userlist.txt /etc/pgbouncer/
# The address of the PostgreSQL server behind PgBouncer.
ENV UPSTREAM_HOST=127.0.0.1 UPSTREAM_PORT=5433
USER postgres
ENTRYPOINT ["sh", "-c", "sed \"s/@HOST@/$UPSTREAM_HOST/; s/@PORT@/$UPSTREAM_PORT/\" /etc/pgbouncer/pgbouncer.ini > /tmp/pgbouncer.ini && exec pgbouncer /tmp/pgbouncer.ini"]

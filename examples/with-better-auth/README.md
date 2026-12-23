# Stratum + Better Auth

Each organization of the Better Auth organization plugin is one Stratum tenant.
A request gets the tenant of the active organization of its session, after Better
Auth checks that the user is a member.

The guide [Multi-tenancy with Better Auth](../../website/src/content/docs/guides/better-auth.mdx)
explains the code and shows the requests to try.

## Run

You need Node.js 20.19 or later and an empty PostgreSQL database.

```bash
npm install
psql "postgres://postgres:...@localhost:5432/app" -f setup.sql   # one time, as a superuser

export DATABASE_URL=postgres://stratum_app:stratum_dev@localhost:5432/app
export DATABASE_ADMIN_URL=postgres://stratum_admin:stratum_dev@localhost:5432/app
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export BETTER_AUTH_URL=http://localhost:3000
npm run dev
```

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET`, `POST` | `/api/auth/*` | The routes of Better Auth |
| `GET` | `/api/projects` | Lists the projects of the tenant |
| `POST` | `/api/projects` | Creates a project in the tenant. Body: `{ "name": "..." }` |

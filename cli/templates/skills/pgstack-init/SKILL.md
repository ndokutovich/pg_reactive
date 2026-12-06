---
name: pgstack-init
description: Work in a pgStack project — start the stack, run migrations, inspect status, reach Studio, and know which posture you are in. Use when orienting in a scaffolded project, when the stack will not start, or when moving a project to production.
---

# Working in a pgStack project

pgStack is two containers: `pgstack-postgres` (PostgreSQL plus the
`pg_reactive` extension) and `pgstack-proxy` (REST, auth, realtime, storage,
edge functions, Studio). The proxy is stateless; PostgreSQL holds everything.

## Layout

```
docker-compose.yml      the runnable stack (published images, nothing compiles)
.env                    generated secrets — never commit, never paste into docs
pgstack.config.json     ports and schema names
migrations/             numbered SQL, applied in order
public/                 static files served by the proxy
types/                  output of `pgstack generate types`
seed.sql                optional seed data
```

## Commands

| Command | Use |
|---|---|
| `npx pgstack dev` | start PostgreSQL and the proxy |
| `npx pgstack status` | containers, proxy health, migration state, subscription count |
| `npx pgstack logs` | tail the stack |
| `npx pgstack migration create <name>` / `run` / `rollback` / `status` | schema changes |
| `npx pgstack db shell` | psql against the project database |
| `npx pgstack db reset` / `seed` | wipe, reseed |
| `npx pgstack studio` | open Studio in a browser |
| `npx pgstack generate types` | TypeScript types from the live schema |
| `npx pgstack functions new` / `list` / `deploy` | edge functions |
| `npx pgstack deploy` | ship to a remote Docker host over SSH |

## Before changing anything

1. `npx pgstack status` — is the stack up, are migrations applied, how many
   subscriptions are live?
2. Read `.env` only to learn which variables exist. Do not print values.
3. Schema changes go through `migrations/`. The bootstrap migration
   (`00000000000000_pgstack_init.sql`) sets up roles, RLS defaults and grants —
   do not re-create those objects.

## Posture: development versus production

`PGSTACK_ENV` decides how strict the proxy is.

- `development` — placeholder secrets accepted, SQL endpoint available.
- `production` — the proxy **refuses to start** with placeholder or short
  secrets, and requires SMTP unless `EMAIL_ENABLED=false`.

Moving to production is not editing a flag: generate real secrets
(`bash scripts/bootstrap-env.sh` from the repository, or `openssl rand -base64 32`
per variable), set `PGSTACK_ENV=production`, and expect the first boot to fail
until every secret is real. That failure is the validator doing its job.

## Two rules that are easy to break

**Never grant `EXECUTE` on `pgr.subscribe` to an application role.** The
function stores SQL that `SECURITY DEFINER` triggers later re-execute; an app
role that can call it, and can create objects on a schema in its search path,
can run code as the definer. Register subscriptions through purpose-built
wrappers — see the `pgstack-live-query` skill.

**After a database restart, subscriptions must be restored.** Shared memory is
wiped; the catalog survives, and crash recovery truncates the UNLOGGED snapshot
tables. The bundled entrypoints call `SELECT pgr.restore_subscriptions();` on
boot, but a manual `postgres` restart in a custom setup does not. Until it runs,
subscribed queries emit nothing and nothing complains — REST keeps working, so
the app looks healthy while every live screen is frozen.

**Live queries are not protected by RLS.** The subscription's SQL runs in a
`SECURITY DEFINER` trigger, so row policies do not apply to it. Scope belongs in
the query text; `audience` decides delivery only. See
`pgstack-auth-isolation`.

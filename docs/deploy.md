# Deploying the API (Cloudflare Worker + Neon)

Runs on your computer (needs a Cloudflare login); the build sandbox has none.

1. `npx wrangler login`
2. Secrets, in one go from the JSON file you were given (never commit it; delete it afterwards):
   `npx wrangler secret bulk worker-secrets.json`
   Keys: `ADMIN_TOKEN` (the operator console password, 8+ characters you can remember; rate-limited per address by `ADMIN_LIMITER`; the API answers 404 on `/v1/admin` without it), `DATABASE_URL` (Neon **pooled** host, runtime role `dontalist_rt`), `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `PASSWORD_SERVICE_URL`.
3. Database, first time only: `node --env-file=.dev.vars tools/migrate.ts` with `DATABASE_URL_MIGRATE` set to the owner role's direct (non-pooled) Neon string. It applies the three files in `db/migrations`. If the database still holds the old 18-file history, reset it first (see docs/postgres-architecture.md, "Schema squash"): the migrator refuses a database whose recorded files differ.
4. `npm run deploy` (`workers_dev: true`, so it answers on `dontalist-api.<your-subdomain>.workers.dev` before the custom domain exists; the custom domains `app.` and `api.dontalist.com` are in `wrangler.jsonc` vars).
5. First owner account: `npm run create-clinic` (uses the OWNER string, direct host, in `.dev.vars` as `MIGRATE_DATABASE_URL`-style; see `tools/create-clinic.ts`).
6. The app Worker (`/home/claude/dental`) needs `PUBLIC_API_URL` (the API address) and its `config.json` `apiUrl`; without them the app cannot sign anyone in (there is no local mode any more).
7. Check: `curl https://<worker-host>/health`, then sign in from the app with its `/config.json` `apiUrl` set to that host.

Roles: `neondb_owner` migrates and creates clinics (never in the Worker). `dontalist_rt` is the Worker's role (granted in `db/migrations/0003_access.sql`). An older role `dontalist_app` that Neon created with admin rights is no longer used or granted anything; delete it in the Neon console (Roles).
Rotate: the runtime password was generated in the build sandbox and shown in chat. Reset it (`ALTER ROLE dontalist_rt PASSWORD '...'` as owner) and run `wrangler secret put DATABASE_URL` again.

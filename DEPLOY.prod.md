# Production deploy

Backend + Postgres + OCR run in Docker behind the **existing manual nginx proxy**
at `../euras/eurasians-proxy` (container `nginx-proxy`, network `nginx-proxy`).
Web is a static build on **Cloudflare Pages** (not in this stack).

```
Cloudflare Pages (web SPA) ──HTTPS──> nginx-proxy ──> tijaru-backend:3000
                                          │                  ├── postgres (internal only)
                                     (only 443 exposed)      └── ocr:8000 (internal only)
```

Only `nginx-proxy` publishes host ports. `tijaru-backend`, `tijaru-postgres` and
`tijaru-ocr` publish **nothing** — backend is reachable solely via the
`nginx-proxy` network, and receipts never leave the internal network.

## 1. Backend + DB + OCR

Prereqs: the nginx-proxy stack is up and owns the external `nginx-proxy` network,
`ocr-service/` ships inside this repo, so a plain clone is enough.

Run everything from the repo root (where `docker-compose.prod.yml` lives).

```bash
cp .env.prod.example .env.prod
# edit: strong POSTGRES_PASSWORD, matching DATABASE_URL, CORS_ORIGINS (Pages origin),
#       admin creds, JWT secrets:  openssl rand -hex 32   (one per secret)

export NPM_TOKEN=<GitHub PAT with read:packages>   # build-time only: installs the private @euras-tech/einvoice
make deploy        # = docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
```

`make` (no target) lists everything. Prod targets:

| Target | Does |
|---|---|
| `make deploy` | build + start the whole prod stack |
| `make prod-logs` | tail backend logs |
| `make prod-ps` | stack status |
| `make prod-restart` | restart backend only |
| `make prod-migrate` | apply migrations manually |
| `make prod-psql` | psql shell on the prod DB |
| `make prod-backup` | `pg_dump` to `backup-<utc>.sql` |
| `make prod-down` | stop stack, volumes (data) kept |

Every prod target aborts with a hint if `.env.prod` is missing.

- `DATABASE_URL` is read straight from `.env.prod` (backend `env_file`), host `postgres:5432`.
- `.env.prod` is gitignored — never commit it.
- OCR: `tijaru-ocr` on the internal net only; backend reaches it at `http://ocr:8000`.
  `OCR_LANGS=fr` by default; `fr,ar` adds an Arabic pass and roughly doubles latency.
- Receipt images persist in the `tijaru-uploads` volume mounted at `/srv/uploads`.
- Backend joins the `nginx-proxy` network with alias `tijaru-backend`.
- Container just serves; schema is applied separately by sqitch (`make prod-db-up`). No seed in prod.
- Image: multi-stage `Dockerfile.prod` (build context = repo root) — debian-slim,
  dev deps pruned, non-root.

## 2. nginx route (api.tijaru.ma)

The site conf already lives at:
`../euras/eurasians-proxy/nginx/sites-available/api.tijaru.ma.conf`
(proxies `api.tijaru.ma` → `http://tijaru-backend:3000`).

The vhost resolves `tijaru-backend:3000` through the Docker DNS at request time
instead of using an `upstream {}` block. That matters: nginx resolves upstream
hostnames at startup, so with a static upstream a missing backend container
aborts the whole config and takes **every other site on that proxy** down. Now
it returns a local 502 and recovers on its own once the backend is back.

**Two blockers before this vhost can serve traffic:**

1. **No certificate.** `euras/eurasians-proxy/ssl/api.tijaru.ma/` does not exist.
   The conf is already included by `sites-available/*.conf`, so reloading the
   proxy without the cert fails the config test and takes all sites with it.
2. **Port 80 is not published.** `docker-compose.yml` in the proxy stack has
   `# - "80:80"` commented out and mounts no `/var/www/certbot` webroot, so
   HTTP-01 validation cannot work and the HTTP→HTTPS block never receives
   traffic. Either issue via **DNS-01**, or publish 80 + mount a webroot.

```bash
# Cert must land where the conf expects it:
#   euras/eurasians-proxy/ssl/api.tijaru.ma/{fullchain,privkey}.pem
#   -> /etc/nginx/ssl/api.tijaru.ma/... inside the container

cd ../euras/eurasians-proxy
make check      # nginx -t inside the proxy container
make reload     # nginx -s reload
```

Point DNS `api.tijaru.ma` → the server, and issue the cert **before** reloading.

Verified locally against the real backend container (self-signed cert, nginx
on :8443): `/api/health` → 200 `{"status":"ok","database":"up"}`, `/api/v1/products`
→ 401, `/api/docs` → 404 at the edge, one copy each of HSTS / nosniff /
Referrer-Policy, and a clean 502 (not a crash) with the backend disconnected.

## 3. Web (Cloudflare Pages)

| Setting              | Value                                    |
|----------------------|------------------------------------------|
| Root directory       | `web`                                    |
| Build command        | `npm run build`                          |
| Build output dir     | `dist`                                   |
| Env var (Production) | `VITE_API_URL=https://api.tijaru.ma/api/v1` |

- SPA deep links handled by `web/public/_redirects` (`/* /index.html 200`).
- The Pages origin **must** be in the backend `CORS_ORIGINS`.

## Stock lots (migration 015-stock-lots)

FIFO costing + margins. Rehearsed on `backup-dev-20261116-154713.sql` (51 levels -> 49 opening lots, invariant 0 rows).

1. **Back up first:** `make prod-backup` (dev: `make db-backup`).
2. **Deploy in a quiet window:** `make prod-db-up`. The backfill is one `INSERT ... SELECT` (one `opening` lot per positive stock level, cost = `avgCost`, else `products.purchase`); the migration sets `lock_timeout 10s` and runs in one transaction.
3. **Check:** run `scripts/check-lot-invariant.sql` (owner role): **zero rows expected**. A row = lots and `stock_levels` disagree; sales on that product return `lot_mismatch` until fixed (the ledger never self-heals).
4. **Rollback:** revert of this change only (`migrations/revert/015-stock-lots.sql`, drops both tables and `movements.unit_cost/unit_price`) via the migration tool. Do not use `db-down` (reverts everything).
5. Behaviour to know:
   - The first lots are `opening` lots at the average cost; sales **before** the deploy carry no cost snapshot, so margins start at the deploy date.
   - `GET/PATCH /products/:id/lots` require `products.viewPurchasePrice` (owner/admin/manager). Margins endpoint stays `reports.view`.
   - `/reports/value` now values stock from lots.
   - `prisma/seed.ts` now tops up opening lots; before this fix a freshly seeded dev DB returned `lot_mismatch` on every sale.
   - Two migrations are numbered 015 (`015-invoice-prefixes`, `015-stock-lots`); names are unique so the plan accepts it. The `013`/`014`/`015-invoice-prefixes` deploy files must be committed with `sqitch.plan` or a deploy breaks.

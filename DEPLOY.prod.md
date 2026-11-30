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

# set PACKAGES_TOKEN=<GitHub PAT with read:packages> in .env.prod (build-time only: installs the private @euras-tech/einvoice)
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

Run everything from `backend/`. Every SQL file below runs as the **DB owner** (`$POSTGRES_USER`,
superuser): the app role `tijaru_app` is under FORCE RLS and, with no tenant set, sees no rows,
so the invariant check would return 0 rows = a false "healthy".

```sh
PC="docker compose -f docker-compose.prod.yml --env-file .env.prod"
owner_sql() { $PC exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; }
```

### Pre-checks (read-only, before the window)

```sh
# 1. role flags: the owner must be superuser or BYPASSRLS; tijaru_app must be neither
echo "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN (current_user, 'tijaru_app');" | owner_sql
# 2. must be 0: a negative or NaN level gets no opening lot and breaks the invariant
echo "SELECT count(*) FROM app.stock_levels WHERE qty < 0 OR qty = 'NaN';" | owner_sql
# 3. must be 0: a negative opening cost violates stock_lots.unit_cost >= 0 and aborts the migration
echo "SELECT count(*) FROM app.stock_levels s JOIN app.products p ON p.id = s.\"productId\"
      WHERE s.qty > 0 AND s.\"avgCost\" <= 0 AND p.purchase < 0;" | owner_sql
```

### Deploy (exact order)

1. `make prod-backup`
2. **Stop the backend:** `$PC stop backend`. The old backend writes `stock_levels` without lots;
   anything it writes after the backfill becomes a `lot_mismatch`. Never leave the old backend
   running on the new schema.
3. `make prod-db-up` (the migration locks `stock_levels` in EXCLUSIVE mode, `lock_timeout 10s`,
   one transaction; backfill = one `opening` lot per positive level, cost `avgCost`, else `products.purchase`).
4. `owner_sql < scripts/check-lot-invariant.sql` → **zero rows expected**.
5. `make deploy` (builds and starts the new backend).
6. `owner_sql < scripts/check-lot-invariant.sql` again → zero rows.

If the check lists rows:
- positive `difference` (level > lots): `owner_sql < scripts/repair-lot-gaps.sql` (tops up the gap
  as an `opening` lot, idempotent), then check again.
- negative `difference` (lots > level): **only the check script detects this**; sales never fail on
  it (the level is the stock guard), the extra lots just linger and skew costs. Not auto-repaired: fix with an inventory count or by hand.

### Rollback

1. Redeploy the **old backend first**: `$PC stop backend`, check out the previous release, `make deploy`.
   (The old code ignores the new tables/columns, so it runs on the new schema.)
2. Then revert **only** `015-stock-lots`, from a checkout of the new release (it holds
   `migrations/revert/015-stock-lots.sql`), e.g. `git worktree add /tmp/tijaru-lots <new-sha>`,
   copy `.env.prod` there, `cd /tmp/tijaru-lots`:
   ```sh
   make prod-db-status   # 015-stock-lots must be the last deployed change
   . ./.env.prod && SQITCH_NETWORK=tijaru-backend_internal \
     ./sqitch revert -y --to 015-invoice-prefixes \
     "db:pg://$POSTGRES_USER:$POSTGRES_PASSWORD@tijaru-postgres:5432/$POSTGRES_DB"
   ```
   `--to` reverts every change after `015-invoice-prefixes`: if anything was deployed after
   `015-stock-lots`, stop and revert by hand. **Never `make db-down`** (reverts everything).
   The revert drops `stock_lots`, `lot_consumptions`, `movements.unit_cost/unit_price`: lot costs
   and margins recorded since the deploy are lost (take a `make prod-backup` first).

### Behaviour to know

- Margins start at the deploy date: movements written before it have no cost snapshot
  (`unit_cost` NULL) and are left out of sales, losses and returns alike. A return recorded
  **after** the deploy for a sale made **before** it is costed at the average cost and does count
  (lowers revenue and COGS of the window it falls in).
- One rule for the lots view and margins: sale = `out` with a price or reason `vente` (zero revenue
  without price); loss = any other priceless `out`; transfers neither (D-060).
- POS movements store the price excl. VAT after the ticket discount (prorated, D-060).
- Purchase cost visibility (D-057): `GET/PATCH /products/:id/lots` and `GET /reports/margins` need
  `products.viewPurchasePrice` (owner/admin/manager by default); `/reports/value` stays `reports.view`.
  For users without that capability `purchase`, `avgCost` and `unitCost` are stripped from
  product, movement and report payloads.
- `/reports/value` now values stock from lots.
- `prisma/seed.ts` and `scripts/seed-demo-account.sql` top up opening lots for the stock they write.
- Two migrations are numbered 015 (`015-invoice-prefixes`, `015-stock-lots`); names are unique so the plan accepts it. The `013`/`014`/`015-invoice-prefixes` deploy files must be committed with `sqitch.plan` or a deploy breaks.

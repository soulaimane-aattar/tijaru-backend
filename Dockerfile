# Stock — backend (NestJS + Kysely). Multi-stage. DB schema is applied by sqitch (`make db-up`), not on boot.

# ─── builder ───────────────────────────────────────────────────────────────
FROM node:20-slim AS builder
WORKDIR /app

# python3/make/g++: native deps (bcrypt) compile.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# @euras-tech/einvoice comes from GitHub Packages (private): the token exists only in this builder stage
# (the final stage copies node_modules/dist only), and the .npmrc holding it is deleted right after install.
ARG NPM_TOKEN
COPY .npmrc ./.npmrc
RUN if [ -z "$NPM_TOKEN" ]; then echo "ERROR: no GitHub token for the private @euras-tech/einvoice package. Set PACKAGES_TOKEN (read:packages) in .env / .env.prod." >&2; exit 1; fi \
 && echo "//npm.pkg.github.com/:_authToken=${NPM_TOKEN}" >> .npmrc && npm ci; rc=$?; sed -i '/_authToken/d' .npmrc; exit $rc

COPY . .
RUN npm run build

# ─── runner ────────────────────────────────────────────────────────────────
FROM node:20-slim AS runner
WORKDIR /app
ENV NODE_ENV=production

# Full node_modules + src + tsconfig: `npm run seed` runs prisma/seed.ts.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/src ./src
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/tsconfig.json ./tsconfig.json

EXPOSE 3000

# Optionally seed demo data (SEED_DEMO=true), then serve.
CMD ["sh", "-c", "if [ \"$SEED_DEMO\" = \"true\" ]; then npm run seed; fi && node dist/src/main.js"]

# Migrator image for the shared `appdata` Postgres database.
#
# Holds the single canonical Drizzle journal and is the ONLY thing that applies
# migrations to production. The target database is chosen at run time via
# DATABASE_URL, so the same image migrates `appdata` or any per-PR clone:
#
#   source /var/lib/server/state/postgres.env
#   docker run --rm --network web \
#     -e DATABASE_URL="$APPDATA_DATABASE_URL" \
#     ghcr.io/kss-it-committee/committee/db/migrator:latest
#
# `drizzle-kit migrate` is idempotent: it applies pending migrations and no-ops
# when the journal is already fully applied, so it is safe to re-run every time.
#
# Build from the REPO ROOT:  docker build -f packages/db/Dockerfile .

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS manifests
WORKDIR /repo
COPY . .
RUN mkdir /out && find . -path ./node_modules -prune -o \
      \( -name package.json -o -name package-lock.json \) \
      -type f -not -path "*/node_modules/*" -print \
    | while read -r f; do mkdir -p "/out/$(dirname "$f")" && cp "$f" "/out/$f"; done

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /repo
RUN apk add --no-cache libc6-compat
COPY --from=manifests /out/ ./
RUN npm ci --no-audit --no-fund --workspace packages/db --include-workspace-root

# `migrate` only needs the journal + config — not db/schema.ts.
WORKDIR /repo/packages/db
COPY packages/db/drizzle.config.ts ./
COPY packages/db/drizzle ./drizzle

ENTRYPOINT ["/repo/node_modules/.bin/drizzle-kit", "migrate", "--config=drizzle.config.ts"]

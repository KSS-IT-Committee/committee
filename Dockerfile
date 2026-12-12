# Shared production image for the template Next.js apps in apps/*.
# Build from the REPO ROOT so the shared library (packages/) and the single
# root package-lock.json are in the context:
#
#   docker build --build-arg APP=2026-sousakuten-info -t sousakuten-info .
#
# (apps/2026-chorus has its own Dockerfile because it ships extra runtime files.)
# Mirrors 2026-server-ansible's runtime contract: port 3000, /api/health, and a
# persistent /app/files bind mount.

# --- manifests: only the package.json files + lockfile (plus the shared
# library's bin scripts, which npm ci links into node_modules/.bin), so the
# npm ci layer below is cached until a dependency actually changes.
FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS manifests
WORKDIR /repo
COPY . .
RUN mkdir /out && find . -path ./node_modules -prune -o \
      \( -name package.json -o -name package-lock.json -o -path "./packages/*/bin/*" \) \
      -type f -not -path "*/node_modules/*" -print \
    | while read -r f; do mkdir -p "/out/$(dirname "$f")" && cp "$f" "/out/$f"; done

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS deps
WORKDIR /repo
RUN apk add --no-cache libc6-compat
COPY --from=manifests /out/ ./
RUN npm ci --no-audit --no-fund

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS builder
ARG APP
RUN test -n "$APP" || (echo "build with --build-arg APP=<dir under apps/>" >&2; exit 1)
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /repo/ ./
COPY . .
RUN npm run build --workspace "apps/$APP"

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS runner
ARG APP
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# Where user uploads are written and read. Points at the persistent /app/files
# bind mount (see deploy-app.sh) so uploads survive image swaps / per-PR
# container recreation. Apps that store no files simply ignore it.
ENV FILES_DIR=/app/files

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# `output: standalone` + outputFileTracingRoot (next.config.ts) emits a
# self-contained server laid out like the repo: node_modules/ at the top and
# the app under apps/<app>/server.js. The trace does NOT include public/ or
# .next/static, so copy those in by hand.
COPY --from=builder --chown=nextjs:nodejs /repo/apps/${APP}/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /repo/apps/${APP}/.next/static ./apps/${APP}/.next/static
COPY --from=builder --chown=nextjs:nodejs /repo/apps/${APP}/public ./apps/${APP}/public
# Persistent files dir. At runtime the deploy scripts bind-mount a host dir here
# (which overlays this), but create it owned by the app user so the image is
# also usable — and writable — when run without the mount.
RUN mkdir -p /app/files && chown nextjs:nodejs /app/files

# server.js chdirs to its own directory anyway; starting there also keeps
# `docker exec <container> node scripts/...` working as before.
WORKDIR /app/apps/${APP}
USER nextjs
EXPOSE 3000

CMD ["node", "server.js"]

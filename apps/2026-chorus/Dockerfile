# 2026-chorus production image. Same layout as the shared root Dockerfile,
# plus the files scripts/create-member.mjs needs at runtime. Build from the
# REPO ROOT:
#
#   docker build -f apps/2026-chorus/Dockerfile -t chorus .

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
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /repo/ ./
COPY . .
RUN npm run build --workspace apps/2026-chorus

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# The deploy scripts bind-mount a per-app persistent dir at /app/files. Point
# uploads (e.g. song artwork) there so they survive blue/green swaps.
ENV FILES_DIR=/app/files
ENV UPLOADS_DIR=/app/files

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# `output: standalone` + outputFileTracingRoot emits a self-contained server
# laid out like the repo (node_modules/ at the top, the app under
# apps/2026-chorus/). The trace does NOT include public/ or .next/static, so copy
# those in by hand, plus what scripts/create-member.mjs imports.
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-chorus/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-chorus/.next/static ./apps/2026-chorus/.next/static
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-chorus/public ./apps/2026-chorus/public
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-chorus/scripts/create-member.mjs ./apps/2026-chorus/scripts/create-member.mjs
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-chorus/src/db/schema.ts ./apps/2026-chorus/src/db/schema.ts
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-chorus/src/lib/password.ts /repo/apps/2026-chorus/src/lib/account-validation.ts ./apps/2026-chorus/src/lib/
COPY --from=deps --chown=nextjs:nodejs /repo/node_modules/postgres ./node_modules/postgres
COPY --from=deps --chown=nextjs:nodejs /repo/node_modules/drizzle-orm ./node_modules/drizzle-orm
# Create the files dir owned by the app user so the image is also writable when
# run without the bind mount.
RUN mkdir -p /app/files && chown nextjs:nodejs /app/files

# Start in the app dir so `docker exec <c> node scripts/create-member.mjs`
# works exactly as before.
WORKDIR /app/apps/2026-chorus
USER nextjs
EXPOSE 3000

CMD ["node", "server.js"]

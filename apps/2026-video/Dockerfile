# The video app's production image: the shared root Dockerfile's recipe plus
# ffmpeg and a font, because the app burns each viewer's watermark into the
# pieces it serves (lib/watermark.ts, docs/design.md "Watching"). CI picks an
# app's own Dockerfile over the root one (scripts/affected-apps.mjs). Build
# from the REPO ROOT:
#
#   docker build -f apps/2026-video/Dockerfile -t video .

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
RUN npm run build --workspace apps/2026-video

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV FILES_DIR=/app/files
# Watermarking: ffmpeg (with libx264 and drawtext) and the font it draws with.
RUN apk add --no-cache ffmpeg font-dejavu
ENV VIDEO_FONT_FILE=/usr/share/fonts/dejavu/DejaVuSans.ttf

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-video/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-video/.next/static ./apps/2026-video/.next/static
COPY --from=builder --chown=nextjs:nodejs /repo/apps/2026-video/public ./apps/2026-video/public
RUN mkdir -p /app/files && chown nextjs:nodejs /app/files

WORKDIR /app/apps/2026-video
USER nextjs
EXPOSE 3000

CMD ["node", "server.js"]

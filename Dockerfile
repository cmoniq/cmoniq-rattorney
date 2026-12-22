# Standalone container image for @cmoniq/cmoniq-rattorney.
# Build context: this package directory (or the mirrored cmoniq/cmoniq-rattorney repository).
# Only compiled dist/src and production dependencies cross into the runtime stage under /app.
FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS builder

WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src

RUN npm install --ignore-scripts --no-audit --no-fund \
 && npx --no-install tsc \
 && npm prune --omit=dev

FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist/src ./dist/src

ARG VERSION=0.0.0
ARG REVISION=unknown
ARG SOURCE_URL=https://github.com/cmoniq/cmoniq-rattorney

LABEL org.opencontainers.image.title="rattorney" \
      org.opencontainers.image.description="Request contract process, commit approval gate, and user charter management backed by CouchDB" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="FSL-1.1-ALv2"

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.RATTORNEY_PORT || '8787') + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "dist/src/cli/main.js"]
CMD ["serve"]

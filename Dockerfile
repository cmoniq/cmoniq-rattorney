# Build context: the root of the export of the release (the npm workspaces root and the
# packages of 08_devOps_projects). The packages are workspaces of that root, so they are
# installed together and the tools resolve each other through the root.
# Only compiled dist/ and production dependencies cross into the runtime stage under /app.
FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS builder

WORKDIR /app
COPY package.json package-lock.json /app/
COPY 08_devOps_projects /app/08_devOps_projects

RUN npm ci --ignore-scripts \
 && for pkg in cmoniq-config cmon-logging ide-adapter lockodile rizzler rattorney; do \
      (cd "/app/08_devOps_projects/$pkg" && npx --no-install tsc); \
    done \
 && npm prune --omit=dev

FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS runtime

ENV NODE_ENV=production
WORKDIR /app/08_devOps_projects/rattorney

COPY --from=builder /app/node_modules /app/node_modules
RUN rm -rf /app/node_modules/@cmoniq && mkdir -p /app/node_modules/@cmoniq \
 && ln -s /app/08_devOps_projects/cmoniq-config /app/node_modules/@cmoniq/cmoniq-config \
 && ln -s /app/08_devOps_projects/cmon-logging /app/node_modules/@cmoniq/cmoniq-logging \
 && ln -s /app/08_devOps_projects/ide-adapter /app/node_modules/@cmoniq/cmoniq-ide-adapter \
 && ln -s /app/08_devOps_projects/lockodile /app/node_modules/@cmoniq/cmoniq-lockodile \
 && ln -s /app/08_devOps_projects/rizzler /app/node_modules/@cmoniq/cmoniq-rizzler
COPY --from=builder /app/08_devOps_projects/cmoniq-config/package.json /app/08_devOps_projects/cmoniq-config/package.json
COPY --from=builder /app/08_devOps_projects/cmoniq-config/dist /app/08_devOps_projects/cmoniq-config/dist
COPY --from=builder /app/08_devOps_projects/cmon-logging/package.json /app/08_devOps_projects/cmon-logging/package.json
COPY --from=builder /app/08_devOps_projects/cmon-logging/dist /app/08_devOps_projects/cmon-logging/dist
COPY --from=builder /app/08_devOps_projects/ide-adapter/package.json /app/08_devOps_projects/ide-adapter/package.json
COPY --from=builder /app/08_devOps_projects/ide-adapter/dist /app/08_devOps_projects/ide-adapter/dist
COPY --from=builder /app/08_devOps_projects/lockodile/package.json /app/08_devOps_projects/lockodile/package.json
COPY --from=builder /app/08_devOps_projects/lockodile/dist /app/08_devOps_projects/lockodile/dist
COPY --from=builder /app/08_devOps_projects/rizzler/package.json /app/08_devOps_projects/rizzler/package.json
COPY --from=builder /app/08_devOps_projects/rizzler/dist /app/08_devOps_projects/rizzler/dist
COPY --from=builder /app/08_devOps_projects/rattorney/package.json /app/08_devOps_projects/rattorney/package.json
COPY --from=builder /app/08_devOps_projects/rattorney/dist/src /app/08_devOps_projects/rattorney/dist/src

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

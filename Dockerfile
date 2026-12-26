# Ultra-slim production image for Storage Agent v54 (`sagent`)
FROM node:22-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

COPY src ./src
COPY skills ./skills
COPY scripts ./scripts
RUN pnpm build && pnpm prune --prod

FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    SAGENT_HOME=/data

RUN useradd --create-home --shell /bin/bash sagent && \
    mkdir -p /data && chown -R sagent:sagent /data

COPY --from=builder --chown=sagent:sagent /app/package.json ./
COPY --from=builder --chown=sagent:sagent /app/dist ./dist
COPY --from=builder --chown=sagent:sagent /app/skills ./skills
COPY --from=builder --chown=sagent:sagent /app/node_modules ./node_modules

USER sagent
VOLUME ["/data"]
EXPOSE 7420

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7420/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/dist/index.js"]
CMD ["web", "--host", "0.0.0.0", "--port", "7420", "--no-open"]

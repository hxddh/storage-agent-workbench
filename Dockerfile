# Multi-stage production image for Storage Agent v2 (`sagent`)
# Suitable for Kubernetes pods, VPC bastions, CI runners, and self-hosted Web Workbench.

FROM node:22-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@12.21.0 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
COPY packages/bench/package.json packages/bench/
COPY packages/desktop/package.json packages/desktop/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
RUN pnpm build

FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    SAGENT_DATA_DIR=/data

RUN useradd --create-home --shell /bin/bash sagent && \
    mkdir -p /data && chown -R sagent:sagent /data

COPY --from=builder --chown=sagent:sagent /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=sagent:sagent /app/node_modules ./node_modules
COPY --from=builder --chown=sagent:sagent /app/packages/core/package.json ./packages/core/
COPY --from=builder --chown=sagent:sagent /app/packages/core/dist ./packages/core/dist
COPY --from=builder --chown=sagent:sagent /app/packages/core/playbooks ./packages/core/playbooks
COPY --from=builder --chown=sagent:sagent /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=builder --chown=sagent:sagent /app/packages/cli/package.json ./packages/cli/
COPY --from=builder --chown=sagent:sagent /app/packages/cli/dist ./packages/cli/dist
COPY --from=builder --chown=sagent:sagent /app/packages/cli/node_modules ./packages/cli/node_modules
COPY --from=builder --chown=sagent:sagent /app/packages/web/dist ./packages/web/dist

USER sagent
VOLUME ["/data"]
EXPOSE 7420

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7420/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/packages/cli/dist/index.js"]
CMD ["serve", "--host", "0.0.0.0", "--port", "7420"]

# Multi-stage production image for Storage Agent (`sagent` v52)
# Suitable for Kubernetes pods, VPC bastions, CI runners, and self-hosted Generative Canvas.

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
RUN pnpm build && \
    pnpm --config.node-linker=hoisted --filter @storage-agent/cli deploy --prod --legacy /app/deploy && \
    rm -rf /app/deploy/src /app/deploy/pnpm-lock.yaml /app/deploy/node_modules/.bin /app/deploy/node_modules/@storage-agent/core/src && \
    cp -r /app/packages/cli/dist /app/deploy/dist && \
    cp -r /app/packages/core/dist /app/deploy/node_modules/@storage-agent/core/dist && \
    cp -r /app/packages/core/playbooks /app/deploy/node_modules/@storage-agent/core/playbooks

FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    SAGENT_DATA_DIR=/data

RUN useradd --create-home --shell /bin/bash sagent && \
    mkdir -p /data && chown -R sagent:sagent /data

COPY --from=builder --chown=sagent:sagent /app/deploy ./packages/cli
COPY --from=builder --chown=sagent:sagent /app/packages/web/dist ./packages/web/dist

USER sagent
VOLUME ["/data"]
EXPOSE 7420

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7420/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/packages/cli/dist/index.js"]
CMD ["serve", "--host", "0.0.0.0", "--port", "7420"]

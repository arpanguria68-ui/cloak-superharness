FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS base
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY LICENSE ./LICENSE
COPY scripts/post-deploy-check.mjs ./scripts/post-deploy-check.mjs

# Install dev deps only for tsc build, or run directly via tsx in production
RUN npm install --no-save typescript @types/node @types/express @types/cors @types/multer && \
    npx tsc -p tsconfig.json && \
    cp src/ontology.json dist/ontology.json

EXPOSE 8787
ENV NODE_ENV=production
ENV PORT=8787
# Listen on all interfaces inside the container; docker-compose publishes to host loopback only
ENV HOST=0.0.0.0

# Run as the unprivileged "node" user (uid 1000); the data volume must be writable by it
RUN mkdir -p /data/vault && chown -R node:node /data /app
USER node

CMD ["node", "dist/server.js"]

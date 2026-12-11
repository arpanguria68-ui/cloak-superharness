FROM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4 AS base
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

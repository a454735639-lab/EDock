ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS builder
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app
RUN npm config set registry ${NPM_REGISTRY}
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist/server ./dist/server
COPY --from=builder /app/client/dist ./client/dist
RUN mkdir -p /data && chown -R 1000:0 /data
USER 1000:0
EXPOSE 8000
CMD ["node", "dist/server/server/index.js"]

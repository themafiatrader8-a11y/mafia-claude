# ---- build
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

# ---- run
FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=8787 STORAGE_DIR=/data/storage WEB_DIST=/app/web/dist
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist
RUN mkdir -p /data/storage && chown -R node:node /data
USER node
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "server/dist/index.js"]

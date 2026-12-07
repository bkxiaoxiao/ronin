FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY index.html vite.config.js ./
COPY mobile ./mobile
COPY public ./public

COPY site/public/style.css ./site/public/style.css
COPY site/public/assets ./site/public/assets
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY server ./server
COPY admin ./admin
USER node
EXPOSE 8080
CMD ["node", "server/index.mjs"]

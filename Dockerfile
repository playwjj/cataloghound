# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY apps apps
RUN pnpm --filter @cataloghound/api build && pnpm --filter @cataloghound/web build \
 && pnpm --filter @cataloghound/api deploy --prod --legacy /out

FROM node:22-alpine
ENV NODE_ENV=production PORT=3000 WEB_DIR=/app/web MEDIA_DIR=/data/media FILES_DIR=/data/files
WORKDIR /app
COPY --from=build /out/node_modules node_modules
COPY --from=build /out/package.json package.json
COPY --from=build /src/apps/api/dist dist
COPY --from=build /src/apps/web/dist web
RUN mkdir -p /data/media /data/files && chown -R node:node /data
USER node
VOLUME /data
EXPOSE 3000
CMD ["node", "--enable-source-maps", "dist/main.js"]

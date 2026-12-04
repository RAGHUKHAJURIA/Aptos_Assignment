FROM node:22.22.0-bookworm-slim AS build
ARG VITE_API1_PORT=3001
ARG VITE_API2_PORT=3002
ENV VITE_API1_PORT=$VITE_API1_PORT VITE_API2_PORT=$VITE_API2_PORT
WORKDIR /ui
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22.22.0-bookworm-slim
ENV NODE_ENV=production PORT=8080
WORKDIR /ui
COPY --from=build --chown=node:node /ui/server.mjs ./server.mjs
COPY --from=build --chown=node:node /ui/dist ./dist
USER node
EXPOSE 8080
CMD ["node","server.mjs"]

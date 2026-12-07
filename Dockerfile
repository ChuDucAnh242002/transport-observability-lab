FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json vite.config.mjs ./
RUN npm ci
COPY frontend ./frontend
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --from=build --chown=node:node /app/dist ./dist
USER node
CMD ["node", "src/server.mjs"]

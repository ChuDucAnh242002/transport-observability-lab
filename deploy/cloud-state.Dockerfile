FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node src ./src
USER node
CMD ["node", "src/server.mjs"]

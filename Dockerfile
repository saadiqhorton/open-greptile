FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev && node node_modules/convex/bin/main.js --version

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install --global @openai/codex @anthropic-ai/claude-code
WORKDIR /app
COPY --chown=node:node --from=build /app/package*.json ./
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/src ./src
COPY --chown=node:node --from=build /app/docker/flowcheck ./docker/flowcheck
COPY --chown=node:node --from=build /app/dist ./dist
# The Setup page's "Set up Convex" pushes these functions with the bundled Convex CLI.
COPY --chown=node:node --from=build /app/convex ./convex
RUN mkdir -p /app/.data /home/node/.codex /home/node/.claude && chown -R node:node /app/.data /home/node/.codex /home/node/.claude
USER node
EXPOSE 4311
CMD ["npm", "start"]

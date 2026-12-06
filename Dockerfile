# VoiceMint MCP server, Streamable HTTP (POST /mcp, GET /healthz, GET /readyz).
#   docker build -t voicemint-mcp .
#   docker run --rm -p 8080:8080 -e VOICEMINT_MCP_CONFIRM_SECRET=... voicemint-mcp
# Callers send their own key: "Authorization: Bearer vm_sk_…". The image holds no key.

FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:20-bookworm-slim
# The MCP registry checks this label to tie the image to server.json; the
# source label links the ghcr.io package to this repository.
LABEL io.modelcontextprotocol.server.name="com.alphaaiservice/voicemint-mcp" \
      org.opencontainers.image.source="https://github.com/alphaaiservice/voicemint-mcp" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/http.js"]

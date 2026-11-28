# Production image for the OFMP collaboration and cloud-file API.
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    OFMP_COLLAB_DATA_DIR=/data \
    OFMP_WEB_ROOT=/app/public

WORKDIR /app

# Keep the lockfile-based install repeatable. The server uses the production
# dependencies while the desktop/Electron development dependencies are omitted.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# The API validates snapshots using the editor's model modules, and the same
# image serves the browser editor beneath /ofmp/ for a minimal site integration.
COPY server/ ./server/
RUN mkdir -p /app/public
COPY index.html ./public/index.html
COPY src/ ./public/src/
COPY assets/ ./public/assets/

# PERSISTENT DATA: mount a durable Docker volume at /data.
# This contains members.json, files/ (cloud maps), and collaboration room JSON.
RUN mkdir -p /data && chown -R node:node /app /data
VOLUME ["/data"]

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/collaboration-server.mjs"]

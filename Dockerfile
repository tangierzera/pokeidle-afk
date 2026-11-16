# Use an official lightweight Node.js Debian image
FROM node:20-bookworm-slim

# Install system dependencies, Chromium and dumb-init (to prevent zombie processes)
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    dumb-init \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Copy official Tailscale binaries for optional userspace tailnet proxy routing
COPY --from=docker.io/tailscale/tailscale:stable /usr/local/bin/tailscaled /usr/local/bin/tailscaled
COPY --from=docker.io/tailscale/tailscale:stable /usr/local/bin/tailscale /usr/local/bin/tailscale

# Optimize environment for containerized Chromium execution
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    NODE_ENV=production \
    PORT=3000

WORKDIR /usr/src/app

# Install application dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Copy application source code
COPY . .

# Adjust permissions for non-root execution
RUN sed -i 's/\r$//' /usr/src/app/start.sh && chmod +x /usr/src/app/start.sh && chown -R node:node /usr/src/app
USER node

# Expose HTTP port for UptimeRobot pings and health checks
EXPOSE 3000

# Use dumb-init as PID 1 to ensure graceful shutdown and zombie process reaping
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["/bin/sh", "/usr/src/app/start.sh"]

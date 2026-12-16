# syntax=docker/dockerfile:1

FROM node:20-alpine AS base
WORKDIR /app
ENV NODE_ENV=production

# Install dependencies separately for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy application source.
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# Sessions (WhatsApp auth state) are persisted via a volume.
RUN mkdir -p /app/sessions

# HTTP API + dashboard
EXPOSE 3000
# MQTT TCP broker
EXPOSE 1883
# MQTT over WebSocket (optional, enable with MQTT_WS_ENABLED=true)
EXPOSE 8083

# Basic healthcheck against the HTTP endpoint.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]

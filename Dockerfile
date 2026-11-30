FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production POSTPILOT_DB=/data/postpilot.db
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
COPY examples ./examples
COPY postpilot.config.example.json .env.example ./
RUN mkdir -p /data /work && chown -R node:node /data /work
USER node
WORKDIR /work
VOLUME ["/data", "/work"]
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1
ENTRYPOINT ["node", "/app/bin/postpilot.js"]
CMD ["start", "--port", "8080"]

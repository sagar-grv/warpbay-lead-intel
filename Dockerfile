FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python-is-python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/requirements.txt ./scripts/requirements.txt
RUN python -m pip install --break-system-packages --no-cache-dir -r scripts/requirements.txt
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY server ./server
COPY db ./db
COPY scripts ./scripts
COPY tests/loader.mjs ./tests/loader.mjs
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["node", "--import", "./tests/loader.mjs", "server/main.ts"]

# AgentHub — single-container deployment (client build + API server, one origin).
# Used by Back4app Containers free tier (256 MB RAM): keep the image lean and
# cap the Node heap so the process stays inside the memory limit.
FROM node:20-slim

# Prisma engines need OpenSSL + CA certificates on Debian slim.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# --- Client build (static assets served by the API via SERVE_CLIENT=true) ---
COPY client/package.json client/package-lock.json ./client/
RUN npm --prefix client ci --no-audit --no-fund
COPY client ./client
RUN npm --prefix client run build \
  && rm -rf client/node_modules client/src

# --- Server dependencies + Prisma client ---
COPY server/package.json server/package-lock.json ./server/
RUN npm --prefix server ci --no-audit --no-fund
COPY server ./server
RUN cd server && npx prisma generate \
  && rm -rf node_modules/embedded-postgres node_modules/@embedded-postgres

ENV NODE_ENV=production \
    SERVE_CLIENT=true \
    PORT=8080 \
    NODE_OPTIONS=--max-old-space-size=192

EXPOSE 8080

# First deploy creates the schema on the empty database; later deploys are
# no-ops when the schema is unchanged. Switch to `prisma migrate deploy`
# before real users (see docs/DEPLOYMENT.md).
CMD ["sh", "-c", "cd server && npx prisma db push --skip-generate && node src/index.js"]

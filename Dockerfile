# One image for both processes. The web service runs the default command;
# the worker runs `npm run worker:prod` (see render.yaml / README).
FROM node:22-bookworm-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# Prisma's migration engine needs OpenSSL.
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

FROM base AS build
# The postinstall step runs `prisma generate`, which needs the schema.
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci
COPY . .
# No database or secrets are needed to build: every page renders at request time.
RUN npm run build

FROM base AS run
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app ./
USER node
EXPOSE 3000
# Applies pending migrations, makes sure a first admin exists, then serves on $PORT (default 3000).
CMD ["npm", "run", "start:prod"]

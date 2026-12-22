# Multi-stage Dockerfile for SlickSync
FROM oven/bun:1-alpine AS base

# Install npm for building
RUN apk add --no-cache libc6-compat openssl3 curl npm
WORKDIR /app

# Deps stage - install dependencies. The lock files come along so that
# --frozen-lockfile has something to hold to. Without them bun found no lock,
# resolved the newest matching version of every package at build time, and an
# image carried versions that no test had run against.
FROM base AS deps
WORKDIR /app
COPY package*.json bun.lock ./
COPY client/package*.json client/bun.lock ./client/
COPY prisma ./prisma/
RUN bun install --frozen-lockfile
RUN cd client && bun install --frozen-lockfile

# Runtime dependencies only. The image used to ship whatever the build needed,
# so every release carried eslint, nodemon, concurrently and their transitive
# tree to every self-hoster - none of which runs in the container. Note that
# prisma itself is a real runtime dependency here, because scripts/start.sh
# applies the schema on every boot, so it lives under dependencies rather than
# being dropped by this install.
FROM base AS prod-deps
WORKDIR /app
COPY package*.json bun.lock ./
COPY prisma ./prisma/
RUN bun install --frozen-lockfile --production

# Build stage
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/client/node_modules ./client/node_modules
COPY . .

# Set build-time variables first. private unless the build says otherwise
# (the release workflows always pass it); it must match the default below,
# or a plain `docker build .` made a household frontend inside a public image.
ARG INSTANCE=private

# Generate Prisma client with correct engine
ENV PRISMA_CLI_BINARY_TARGETS="linux-musl-openssl-3.0.x,linux-musl-arm64-openssl-3.0.x"
RUN rm -rf node_modules/.prisma node_modules/@prisma/client/runtime/libquery_engine-*.so.node 2>/dev/null || true
# Copy the appropriate schema file based on INSTANCE
RUN if [ "$INSTANCE" = "public" ]; then \
        cp prisma/schema.postgres.prisma prisma/schema.prisma; \
    else \
        cp prisma/schema.sqlite.prisma prisma/schema.prisma; \
    fi
# Use the main schema file for generation
RUN npx prisma generate --schema=prisma/schema.prisma

# Set environment variables
ARG NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL:-}
ENV INSTANCE=$INSTANCE

# Build Next.js frontend with derived NEXT_PUBLIC_AUTH_ENABLED. The build
# stamp is written first (next.config.ts inlines it into every page) and
# copied into .next afterwards, where the server reads it for
# /api/health/build - open tabs compare the two to notice an update.
RUN cd client && \
    date +%s > .build-stamp && \
    NEXT_PUBLIC_AUTH_ENABLED=$( [ "$INSTANCE" = "public" ] && echo true || echo false ) \
    NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL:-} \
    npm run build && \
    cp .build-stamp .next/build-stamp

# Production stage
FROM base AS production
WORKDIR /app

# Create app user for security
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 appuser

# Create data and logs directories with proper ownership for appuser
RUN mkdir -p /app/data /app/logs && chown -R appuser:nodejs /app/data /app/logs

# Install runtime dependencies. coreutils provides stdbuf, needed to force
# line-buffered stdout/stderr on the backend process below — bun appears to
# fully-buffer (rather than line-buffer) output when backgrounded in a
# non-TTY context, which was making the backend's own console output never
# reach `docker logs` at all despite the process running correctly.
RUN apk add --no-cache curl openssl3 npm coreutils

# Set environment variables for Prisma
ENV PRISMA_CLI_BINARY_TARGETS="linux-musl-openssl-3.0.x,linux-musl-arm64-openssl-3.0.x"

# Allow building instance-specific images (private/public) and set default instance
ARG INSTANCE=private
ENV INSTANCE=$INSTANCE
ENV NEXT_PUBLIC_DEBUG=false

# Baked-in build identity (the pushed tag, e.g. "beta-v1.60.52" or "v1.60.0")
# for the Health page's "what's actually running" display - see the release
# workflows for where --build-arg APP_VERSION is passed. Defaults to "dev"
# for a manual/local build with no tag context.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION

# Copy built application
COPY --from=builder --chown=appuser:nodejs /app/package*.json ./
# Runtime tree, not the build tree. The generated Prisma client is layered on
# from the builder a few lines below, since it is produced during the build.
COPY --from=prod-deps --chown=appuser:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=appuser:nodejs /app/server ./server
COPY --from=builder --chown=appuser:nodejs /app/prisma ./prisma
# Ensure the correct schema.prisma file is available at runtime
RUN if [ "$INSTANCE" = "public" ]; then \
        cp prisma/schema.postgres.prisma prisma/schema.prisma; \
    else \
        cp prisma/schema.sqlite.prisma prisma/schema.prisma; \
    fi
COPY --from=builder --chown=appuser:nodejs /app/node_modules/.prisma ./node_modules/.prisma
# The frontend runs as Next's standalone server (output: 'standalone' in
# next.config.ts), which carries the few packages it uses inside
# .next/standalone - so the client's own node_modules (about 760 MB) is no
# longer copied in. The rest of .next stays for the build stamp the health
# route reads.
COPY --from=builder --chown=appuser:nodejs /app/client/.next ./client/.next
COPY --from=builder --chown=appuser:nodejs /app/client/package*.json ./client/
COPY --from=builder --chown=appuser:nodejs /app/client/public ./client/public
COPY --from=builder --chown=appuser:nodejs /app/client/next.config.ts ./client/

# The standalone server serves its static assets from .next/static and the
# public folder from public, both beside its own server.js - Next leaves
# copying them there to the deployment.
RUN test -f /app/client/.next/standalone/server.js && \
    cp -r /app/client/.next/static /app/client/.next/standalone/.next/static && \
    cp -r /app/client/public /app/client/.next/standalone/public && \
    chown -R appuser:nodejs /app/client/.next/standalone

# Use maintained startup script that selects Prisma schema based on DATABASE_URL
COPY --from=builder --chown=appuser:nodejs /app/scripts/start.sh /app/start.sh
RUN chmod +x /app/start.sh

# Bring along the rest of scripts/ (one-off maintenance scripts run via
# `docker exec` - e.g. fix-stale-watch-activity-dates.js) - only start.sh
# itself was being copied above, everything else silently never made it
# into the image.
COPY --from=builder --chown=appuser:nodejs /app/scripts ./scripts

# Fetch Prisma's schema engine now, while the build can write to
# node_modules, rather than on every boot. start.sh's schema step needs it,
# and a container run as another user - a compose `user:` set to match a
# data volume's owner - cannot write there to fetch it: the schema step then
# fails and the app starts against an out-of-date database. The folders are
# left writable for any user in case a later Prisma wants to add to them.
RUN bunx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script > /dev/null 2>&1 || true; \
    chmod -R a+rwX node_modules/@prisma node_modules/.prisma 2>/dev/null || true

# Switch to non-root user
USER appuser

# Expose ports
EXPOSE 3000 4000

# Health check - probes BOTH processes, because this container runs two and
# either can fail independently. The previous version checked only the
# frontend (port 3000), which meant a dead backend left the container
# reporting "healthy" while every API request failed - that exact failure
# happened in practice and went unnoticed because of this.
#
# The backend's /health additionally does one trivial DB round-trip and
# answers 503 if the database is unreachable, so `curl -f` fails on a
# degraded database too, not just on a dead process.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD curl -f http://localhost:4000/health && curl -f http://localhost:3000/ || exit 1

# Start the application
CMD ["./start.sh"]
# syntax=docker/dockerfile:1
# ── Stable Brain application payload ─────────────────────────────────────
# Standalone builds use the public CarapaBot runtime (harnesses come from its
# separately installed volume). Deployment-specific builders may supply a
# lighter application-build base and their own runtime image.
ARG BRAIN_RUNTIME_BASE=carapa-bot:0.2.0
ARG BRAIN_BUILD_BASE=${BRAIN_RUNTIME_BASE}
FROM ${BRAIN_BUILD_BASE} AS brain-app

USER root

WORKDIR /app

# Install dependencies first (layer cache)
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile \
    && rm -rf /opt/bun/install/cache

ARG GIT_COMMIT=unknown
RUN echo "$GIT_COMMIT" > /app/VERSION
RUN date -u +%Y-%m-%dT%H:%M:%SZ > /app/BUILD_TIME

# Copy source and agent template
COPY tsconfig.json ./
COPY src/ ./src/
COPY init_agent/ ./init_agent/
COPY init_group/ ./init_group/
COPY bin/ /usr/local/bin/

# ── Public Brain image: agent runtime + cached application payload ────────
FROM ${BRAIN_RUNTIME_BASE}

USER root
WORKDIR /app
COPY --link --from=brain-app --chown=1000:1000 /app/ /app/
COPY --link --from=brain-app /usr/local/bin/brain-emit /usr/local/bin/brain-emit
COPY --link --from=brain-app /usr/local/bin/brain-decision /usr/local/bin/brain-decision
COPY --link --from=brain-app /usr/local/bin/brain-triggers /usr/local/bin/brain-triggers

USER ubuntu

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3100/health || exit 1

CMD ["bun", "run", "/app/src/index.ts"]

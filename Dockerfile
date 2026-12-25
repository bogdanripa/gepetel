# Gepetel on the Pi. Built for linux/arm64 by .github/workflows/deploy.yml.
#
# Two stages so the runtime image carries no TypeScript toolchain: the builder
# installs everything and compiles src/ -> dist/, the runtime installs only the
# production dependencies and copies the compiled output across.

# ---------- build ----------
FROM node:22-slim AS build
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc

# ---------- runtime ----------
FROM node:22-slim
# curl is what the healthcheck runs; node:*-slim does not ship it.
RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /srv

COPY package.json package-lock.json ./
# date-holidays and what it brings weigh 48 MB, most of it files Node never
# loads: browser bundles, source maps, a second (CommonJS) copy, typings. In
# the same RUN, or the layer keeps them. The check after dist/ is copied fails
# the build if a new version needs one of these.
RUN npm ci --omit=dev && npm cache clean --force \
    && cd node_modules \
    && rm -rf date-holidays/data date-holidays/dist date-holidays/lib date-holidays/types \
        astronomia/lib astronomia/types \
        moment/dist moment/min moment/src moment/locale moment-timezone/builds

COPY --from=build /srv/dist ./dist
# RO: Orthodox Easter; KR: the lunar calendar; JP: equinoxes; SA: the Islamic one.
RUN node -e 'import("./dist/holidays.js").then(async h => { for (const country of ["RO", "GB", "KR", "JP", "SA"]) { const r = await h.publicHolidays({ country }); if (!r.holidays?.length) throw new Error(country + ": " + JSON.stringify(r)); } })'
# src/prompts.ts resolves prompts/ as a sibling of dist/, so the layout has to match
# the repo's: /srv/dist and /srv/prompts.
COPY prompts ./prompts
# Real moments replayed against the live model (dist/replay.js); small, and needed where the key is.
COPY replays ./replays

# The marketing pages, for the extensionless URLs only. The static host serves a
# file at its exact path, so /privacy.html is its job and /privacy falls through
# to here — which means Express needs the page itself. Only the HTML: the images
# and fonts those pages reference are still fetched from the bundle.
COPY website/*.html ./website/

# Reported by /api/health, so a deploy can be confirmed rather than assumed.
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA

# Port 80 needs root, so no USER line. app.ts binds '::' (dual-stack in Node) —
# the healthcheck below reaches it over IPv6 localhost, the proxy over IPv4.
ENV PORT=80
ENV NODE_ENV=production
EXPOSE 80

# Same path as the app's configured health_path. --start-interval is kept because
# Coolify cannot express it, and it is what makes a cold start resolve in ~0.5s
# instead of waiting out Docker's 5s default before the first probe.
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s \
  --start-interval=250ms \
  CMD curl -fsS http://localhost:80/api/health || exit 1

CMD ["node", "dist/app.js"]

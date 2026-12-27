# Image for verification in docker mode: Node for the candidate's own commands, plus a headless Chromium and Playwright for
# the journey runner. Adapted from ticket-factory docker/verify and docker/journey (MIT).
# Libraries are listed by hand instead of `--with-deps`, which pulls in several hundred MB of fonts and X tools.
FROM node:22-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright CI=1 npm_config_update_notifier=false
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 libdbus-1-3 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 \
      libpango-1.0-0 libcairo2 libx11-6 libxcb1 libxext6 libglib2.0-0 libexpat1 fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.11.0 && npm cache clean --force
# The journey runner's own dependencies live in /runner, owned by root, outside the candidate's folder.
WORKDIR /runner
RUN npm init -y >/dev/null \
 && npm install --no-audit --no-fund playwright-core@1.65.2 ajv@8.17.1 yaml@2.6.0 \
 && npx playwright-core install --only-shell chromium \
 && npm cache clean --force && rm -rf /root/.npm /tmp/* && chmod -R a+rX /ms-playwright
# StrykerJS, for the report-only mutation testing a profile can switch on. Apart from the runner, owned by root.
# It ends a test run's processes with `ps`, which the slim base image does not have.
RUN apt-get update && apt-get install -y --no-install-recommends procps && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/stryker && cd /opt/stryker && npm init -y >/dev/null \
 && npm install --no-audit --no-fund @stryker-mutator/core@10.2.0 && npm cache clean --force && rm -rf /root/.npm /tmp/*
RUN mkdir -p /work && chown node:node /work
USER node
WORKDIR /work
CMD ["sleep", "infinity"]

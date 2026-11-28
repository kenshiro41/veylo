FROM oven/bun:1.4.5 AS bun
FROM mcr.microsoft.com/playwright:v1.65.1-noble
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV VEYLO_VISUAL_CONTAINER=1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /workspace

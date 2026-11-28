FROM oven/bun:1.4.2
WORKDIR /app
COPY src/admin.ts src/consume.ts src/store.ts src/main.ts ./src/
RUN mkdir /data && chown bun:bun /data
USER bun
ENV HUB_HOST=0.0.0.0 HUB_PORT=3080 HUB_DB=/data/hub.sqlite
EXPOSE 3080
# A writable container layer (or an implicit anonymous volume) is not pilot storage.
ENTRYPOINT ["/bin/sh", "-ec", "awk '$5 == \"/data\" { found=1 } END { exit !found }' /proc/self/mountinfo || { echo 'Mount a persistent volume at /data' >&2; exit 1; }; test \"$HUB_DB\" = /data/hub.sqlite || { echo 'Keep HUB_DB on /data' >&2; exit 1; }; exec bun run src/main.ts"]

# strfry は公開イメージのバイナリを無改造で使う（デバッグ情報だけ落とす）。
# 動くのに要るライブラリは /opt/strfry/lib に入れ、strfry にだけ見せる
FROM ghcr.io/dockur/strfry:1.1.4@sha256:eb1704d15b1701fa5cd5cafd1496a561eab72349a13579ba9399911213a8415d AS strfry
RUN apk add --no-cache binutils lmdb-tools \
 && mkdir -p /out/lib \
 && strip -o /out/strfry /app/strfry \
 && cp /usr/bin/mdb_stat /out/ \
 && for l in $(ldd /app/strfry /usr/bin/mdb_stat | awk '$2 == "=>" && $1 !~ /musl/ { print $3 }' | sort -u); do cp -L "$l" /out/lib/; done

FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
COPY --from=strfry /out /opt/strfry
WORKDIR /app
COPY package.json VERSION ./
COPY licenses ./licenses
COPY src ./src
COPY public ./public
RUN LD_LIBRARY_PATH=/opt/strfry/lib /opt/strfry/strfry --version && mkdir /data && chown 1000:1000 /data

ENV NODE_ENV=production \
    DATA_DIR=/data \
    ADMIN_HOST=0.0.0.0 \
    STRFRY_BIN=/opt/strfry/strfry \
    STRFRY_LIBRARY_PATH=/opt/strfry/lib \
    MDB_STAT_BIN=/opt/strfry/mdb_stat
USER 1000:1000
EXPOSE 3850 3851
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.js"]

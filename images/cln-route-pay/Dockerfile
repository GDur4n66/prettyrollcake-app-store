FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202

WORKDIR /app
COPY package.json VERSION ./
COPY src ./src
COPY public ./public
COPY bin ./bin

# CLN のフォルダをつなぎ、lightning-rpc を直接呼ぶ。CLN が root で動く環境（Umbrel）では
# ソケットが 0600 なので、このコンテナも root で動かす（rune 管理と同じ）
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3780 \
    CLN_RPC_SOCKET=/cln/bitcoin/lightning-rpc \
    DB_PATH=/data/app.db

EXPOSE 3780
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.js"]

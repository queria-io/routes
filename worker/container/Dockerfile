# Workers の上限を超える計算を受ける API (src/server.ts)。pnpm build:container で作った server.mjs だけを入れる
FROM node:22-slim
WORKDIR /app
COPY server.mjs .
# standard-2 (6GiB) のうち、経路タイルの多くは JavaScript のヒープの外 (ArrayBuffer) に持つ
ENV NODE_OPTIONS=--max-old-space-size=3072
EXPOSE 8080
CMD ["node", "server.mjs"]

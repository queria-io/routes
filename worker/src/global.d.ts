// ctx.exports の型 (src/container.ts の DataGateway)。wrangler types が作るものと同じ宣言
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./main");
    durableNamespaces: "LongRoutes";
  }
}

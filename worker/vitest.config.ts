import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// 入口の振る舞いは Worker の外 (Node) で試す。道路網は ../js/test/fixture.ts の手元の網を渡す
// @queria-io/routes は ../js のソースを直接読む (npm の @queria-io/routes は dist を指す)
const js = (path: string) => fileURLToPath(new URL(`../js/src/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    // ../js と worker の static-db-builder を 1 つにする
    dedupe: ["static-db-builder"],
    alias: [
      { find: /^@queria-io\/routes$/, replacement: js("index.ts") },
      { find: /^@queria-io\/routes\/sdb\/client$/, replacement: js("sdb/client.ts") },
    ],
  },
  test: { include: ["test/**/*.test.ts"] },
});

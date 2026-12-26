import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// 入口の振る舞いは Worker の外 (Node) で試す。道路網は ../js/test/fixture.ts の手元の網を渡す
// @queria-io/routes は ../js のソースを直接読む (npm の @queria-io/routes は dist を指す)
export default defineConfig({
  resolve: {
    alias: {
      "@queria-io/routes": fileURLToPath(new URL("../js/src/index.ts", import.meta.url)),
      // Worker の中だけにあるモジュール
      "cloudflare:workers": fileURLToPath(new URL("test/cloudflare-workers.ts", import.meta.url)),
    },
  },
  test: { include: ["test/**/*.test.ts"] },
});

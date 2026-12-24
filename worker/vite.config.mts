import { fileURLToPath } from "node:url";

import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const js = (path: string) => fileURLToPath(new URL(`../js/src/${path}`, import.meta.url));

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // ../js と worker の static-db-builder を 1 つにする
    dedupe: ["static-db-builder"],
    // ../js のソースを直接読む (npm の @queria-io/routes は dist を指す)
    alias: [
      { find: /^@queria-io\/routes$/, replacement: js("index.ts") },
      { find: /^@queria-io\/routes\/sdb\/client$/, replacement: js("sdb/client.ts") },
    ],
  },
});

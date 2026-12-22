import { fileURLToPath } from "node:url";

import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // ../js のソースを直接読む (npm の @queria-io/routes は dist を指す)
    alias: { "@queria-io/routes": fileURLToPath(new URL("../js/src/index.ts", import.meta.url)) },
  },
});

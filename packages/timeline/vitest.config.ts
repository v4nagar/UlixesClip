import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Tests run against workspace sources directly (no build step needed for `pnpm test`).
export default defineConfig({
  resolve: {
    alias: { "@ulixes/contracts": fileURLToPath(new URL("../contracts/src/index.ts", import.meta.url)) },
  },
});

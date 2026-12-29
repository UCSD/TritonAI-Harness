import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
  pack: {
    entry: ["src/nodeServer.ts"],
    outDir: "dist-node",
    format: ["esm"],
    platform: "node",
    target: "node22",
    clean: true,
    dts: false,
    sourcemap: false,
    deps: {
      alwaysBundle: (id: string) =>
        !id.startsWith("node:") &&
        id !== "@electric-sql/pglite" &&
        !id.startsWith("@electric-sql/pglite/") &&
        id !== "bufferutil" &&
        id !== "utf-8-validate",
      neverBundle: (id: string) =>
        id === "@electric-sql/pglite" ||
        id.startsWith("@electric-sql/pglite/") ||
        id === "bufferutil" ||
        id === "utf-8-validate",
      onlyBundle: false,
    },
  },
});

import { defineConfig, type Options } from "tsup";

const common: Options = {
  format: ["esm"],
  platform: "node",
  target: "node24",
  splitting: false,
  sourcemap: true,
  clean: true,
  noExternal: [/^@nginx-release-kit\//],
  outExtension: () => ({ js: ".js" }),
};

export default defineConfig([
  {
    ...common,
    entry: { index: "apps/worker/src/index.ts" },
    outDir: "apps/worker/dist",
  },
  {
    ...common,
    entry: { index: "packages/cli/src/index.ts" },
    outDir: "packages/cli/dist",
    banner: { js: "#!/usr/bin/env node" },
  },
  {
    ...common,
    entry: { index: "packages/vite-plugin/src/index.ts" },
    outDir: "packages/vite-plugin/dist",
    dts: true,
  },
]);

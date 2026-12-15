import { build } from "esbuild";
import { mkdirSync } from "node:fs";

mkdirSync("dist/lib", { recursive: true });

await Promise.all([
  build({
    entryPoints: ["src/background/index.ts"],
    outfile: "dist/background.js",
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    sourcemap: true,
  }),
  build({
    entryPoints: ["src/content/index.ts"],
    outfile: "dist/content.js",
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    sourcemap: true,
  }),
  build({
    entryPoints: ["src/background/nativeClient.ts"],
    outfile: "dist/lib/nativeClient.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  }),
  build({
    entryPoints: ["src/background/tabLifecycle.ts"],
    outfile: "dist/lib/tabLifecycle.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  }),
  build({
    entryPoints: ["src/shared/delimiter.ts"],
    outfile: "dist/lib/delimiter.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  }),
  build({
    entryPoints: ["src/content/index.ts"],
    outfile: "dist/lib/contentPipeline.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  }),
  build({
    entryPoints: ["src/content/quotaDetector.ts"],
    outfile: "dist/lib/quotaDetector.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  }),
  build({
    entryPoints: ["src/content/domAdapter.ts"],
    outfile: "dist/lib/domAdapter.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  }),
]);

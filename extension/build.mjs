import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

function computeBundleNonce() {
  const hash = createHash("sha256");
  const collectFiles = (dir) => {
    const entries = readdirSync(dir).sort();
    const out = [];
    for (const name of entries) {
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) out.push(...collectFiles(full));
      else if (st.isFile() && /\.(ts|json)$/i.test(name)) out.push(full);
    }
    return out;
  };
  const files = [
    "manifest.json",
    "selectors.json",
    "rules/asset_diet.json",
    ...collectFiles("src"),
  ];
  for (const f of files) {
    hash.update(f.replace(/\\/g, "/"));
    hash.update("\0");
    hash.update(readFileSync(f));
    hash.update("\0");
  }
  return `bn_${hash.digest("hex").slice(0, 16)}`;
}

mkdirSync("dist/lib", { recursive: true });
const bundleNonce = computeBundleNonce();
writeFileSync("dist/bundle_nonce.txt", bundleNonce, "utf8");

await Promise.all([
  build({
    entryPoints: ["src/background/index.ts"],
    outfile: "dist/background.js",
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    sourcemap: true,
    define: {
      __ORBIT_BUNDLE_NONCE__: JSON.stringify(bundleNonce),
    },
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
    entryPoints: ["src/content/netTap.ts"],
    outfile: "dist/netTap.js",
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    sourcemap: false,
  }),
  build({
    entryPoints: ["src/shared/telemetry.ts"],
    outfile: "dist/lib/telemetry.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  }),
  build({
    entryPoints: ["src/content/netTap.ts"],
    outfile: "dist/lib/netTap.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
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
    entryPoints: ["src/background/zeroDomClient.ts"],
    outfile: "dist/lib/zeroDomClient.mjs",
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

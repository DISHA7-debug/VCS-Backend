import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const outDir = path.join(cliRoot, "dist");
const outFile = path.join(outDir, "cli.js");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(cliRoot, "src/index.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  target: "node26",
  format: "cjs",
  banner: {
    js: "#!/usr/bin/env node",
  },
  external: [],
  sourcemap: false,
});

fs.chmodSync(outFile, 0o755);

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { build } from "esbuild";

const outFile = resolve(process.cwd(), "dist", "nodes", "whatsapp-api.js");

await mkdir(dirname(outFile), { recursive: true });
await build({
  bundle: true,
  entryPoints: [resolve(process.cwd(), "src", "nodes", "whatsapp-api.ts")],
  format: "cjs",
  legalComments: "none",
  outfile: outFile,
  platform: "node",
  target: "node20"
});

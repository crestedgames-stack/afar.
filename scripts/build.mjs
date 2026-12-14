import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { glob } from "node:fs/promises";

await mkdir("dist/public/fonts", { recursive: true });

await build({
  entryPoints: ["src/server.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: "dist/server.js",
  target: "node22",
  external: ["ws", "@neondatabase/serverless"],
  legalComments: "none",
});

await build({
  entryPoints: ["src/client/main.ts"],
  bundle: true,
  format: "iife",
  outfile: "dist/public/app.js",
  target: "es2022",
  minify: true,
  legalComments: "none",
});

await copyFile("src/client/index.html", "dist/public/index.html");
await copyFile("src/client/styles.css", "dist/public/styles.css");
await copyFile("src/client/favicon.svg", "dist/public/favicon.svg");

async function copyFont(pkg, weight, dest) {
  const matches = [];
  for await (const file of glob(`node_modules/@fontsource/${pkg}/files/${pkg}-latin-${weight}-normal.woff2`)) {
    matches.push(file);
  }
  if (matches.length !== 1) {
    throw new Error(`Expected one ${pkg} ${weight} font, found ${matches.length}`);
  }
  await copyFile(matches[0], `dist/public/fonts/${dest}`);
}

await copyFont("figtree", "400", "figtree-400.woff2");
await copyFont("figtree", "600", "figtree-600.woff2");
await copyFont("literata", "400", "literata-400.woff2");
await copyFont("literata", "600", "literata-600.woff2");

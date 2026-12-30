import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("dist", { recursive: true });
await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/app.js",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  sourcemap: false,
  minify: true,
});
await build({
  entryPoints: ["src/replay.ts", "src/interp.ts", "src/targets.ts"],
  outdir: "dist/lib",
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  sourcemap: false,
});
copyFileSync("index.html", "dist/index.html");
for (const family of ["manrope", "ibm-plex-sans"]) {
  const root = "node_modules/@fontsource-variable/" + family;
  copyFileSync(root + "/files/" + family + "-latin-wght-normal.woff2", "dist/" + family + ".woff2");
  copyFileSync(root + "/LICENSE", "dist/" + family + "-license.txt");
}
for (const css of ["console"]) copyFileSync("src/" + css + ".css", "dist/" + css + ".css");

import { build } from "esbuild";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// Use the launcher's compiler settings and source. Never run a submission's build scripts.
export async function buildRunner(srcDir, outfile) {
  const root = await realpath(srcDir);
  const launcher = await readFile(resolve(here, "runner.mjs"), "utf8");
  const controller = await readFile(resolve(here, "controller.ts"), "utf8");
  const result = await build({
    stdin: { contents: controller, sourcefile: "controller.ts", loader: "ts" },
    write: false, bundle: true, platform: "neutral", format: "iife", globalName: "Bridge",
    target: "es2022", tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    plugins: [{
      name: "controller-sources",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, async ({ importer, namespace, path }) => {
          const entry = namespace !== "candidate";
          const prefix = entry ? "../src/" : "./";
          if (!path.startsWith(prefix)) throw new Error("Only local controller modules are allowed");
          const name = path.slice(prefix.length).replace(/\.ts$/, "");
          const file = resolve(root, entry ? "." : dirname(importer), name + ".ts");
          if (!file.startsWith(root + sep) || await realpath(file) !== file) {
            throw new Error("Invalid controller path");
          }
          return { path: relative(root, file), namespace: "candidate" };
        });
        builder.onLoad({ filter: /.*/, namespace: "candidate" }, async ({ path }) => ({
          contents: await readFile(resolve(root, path), "utf8"), loader: "ts",
        }));
      },
    }],
    banner: { js: launcher + "\nfunction load(Math, Error, TypeError, RangeError, Date, performance, crypto, process, globalThis, global, Buffer, RegExp, Intl, Reflect, Proxy, Function, setTimeout, setInterval, fetch, console, structuredClone, WeakMap, WeakSet, FinalizationRegistry, WeakRef, Symbol, queueMicrotask, setImmediate, WebAssembly, SharedArrayBuffer, Atomics, URL, TextEncoder, TextDecoder, MessageChannel, AbortController, navigator) {" },
    footer: { js: "return Bridge.open;\n}\nawait run(load);" },
  });
  await mkdir(dirname(outfile), { recursive: true });
  await writeFile(outfile, result.outputFiles[0].contents);
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const [, , source = resolve(here, "../src"), output = resolve(here, "../dist/runner.mjs")] = process.argv;
  await buildRunner(source, output);
}

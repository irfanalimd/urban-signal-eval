#!/usr/bin/env node
/** Zero-friction launcher for `npm run play`, `npm run watch`, and `npm run sim`. */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const viewerDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const mode = process.argv[2] || "play";
const passthrough = process.argv.slice(3);

function runNpm(args, cwd) {
  if (process.env.npm_execpath) {
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: "inherit" });
  } else {
    execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
      cwd,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
  }
}

if (mode === "play" || mode === "watch") {
  if (!existsSync(join(viewerDir, "node_modules"))) {
    console.log("First-time setup: installing 3D viewer dependencies...");
    runNpm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"], viewerDir);
  }
  if (!existsSync(join(viewerDir, "dist", "app.js"))) {
    console.log("Building 3D viewer...");
    runNpm(["run", "build"], viewerDir);
  }
}

const target =
  mode === "play"
    ? join(viewerDir, "local-tmc.mjs")
    : mode === "watch"
      ? join(viewerDir, "serve.mjs")
      : join(viewerDir, "local-sim.mjs");

const child = spawn(process.execPath, [target, ...passthrough], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));

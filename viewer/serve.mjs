#!/usr/bin/env node
/** Lightweight localhost-only preview server for the 3D Offline Replay Lab (`npm run watch`). */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)));
const dist = join(root, "dist");
const samples = join(root, "sample-replays");
const localReplays = join(root, ".local-replays");

const args = process.argv.slice(2);
let port = Number(process.env.PORT || "8765");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port" && args[i + 1]) {
    port = Number(args[++i]);
  } else if (args[i] === "-h" || args[i] === "--help") {
    console.log("Usage: node serve.mjs [--port 8765]");
    process.exit(0);
  }
}
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid port: ${port} (expected integer 0..65535)`);
  process.exit(1);
}

if (!existsSync(join(dist, "index.html"))) {
  console.error("Viewer bundle missing. Run `npm --prefix viewer run build` first.");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".trpl": "application/octet-stream",
};

const hasLocalSim =
  existsSync(join(localReplays, "your-controller.trpl")) &&
  existsSync(join(localReplays, "fixed-starter.trpl"));
const hasPair0 =
  existsSync(join(samples, "pair0-disrupted.trpl")) &&
  existsSync(join(samples, "pair0-ordinary.trpl"));

const server = createServer((req, res) => {
  const host = (req.headers.host || "").split(":")[0];
  if (host && host !== "127.0.0.1" && host !== "localhost") {
    res.writeHead(403).end("Forbidden");
    return;
  }
  let url;
  try {
    url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }
  if (url.pathname === "/" && !url.search) {
    const localNow =
      existsSync(join(localReplays, "your-controller.trpl")) &&
      existsSync(join(localReplays, "fixed-starter.trpl"));
    if (localNow) {
      res.writeHead(302, {
        location:
          "/?replay=/local-replays/your-controller.trpl&starter=/local-replays/fixed-starter.trpl&view=starter&t=420",
      });
      res.end();
      return;
    }
    if (hasPair0) {
      res.writeHead(302, {
        location:
          "/?replay=/sample-replays/pair0-disrupted.trpl&twin=/sample-replays/pair0-ordinary.trpl&view=twin&t=420",
      });
      res.end();
      return;
    }
  }

  let baseDir = dist;
  let relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
  if (url.pathname.startsWith("/sample-replays/")) {
    baseDir = samples;
    relPath = url.pathname.slice("/sample-replays/".length);
  } else if (url.pathname.startsWith("/local-replays/")) {
    baseDir = localReplays;
    relPath = url.pathname.slice("/local-replays/".length);
  }

  const target = resolve(baseDir, relPath);
  if (!target.startsWith(baseDir + sep) && target !== baseDir) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    res.writeHead(404).end("Not found");
    return;
  }

  const body = readFileSync(target);
  res.writeHead(200, {
    "content-type": MIME[extname(target)] || "application/octet-stream",
    "content-length": String(body.length),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(body);
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE" && !process.argv.includes("--port")) {
    server.listen(0, "127.0.0.1");
    return;
  }
  console.error(`Could not start on port ${port}: ${err instanceof Error ? err.message : err}`);
  console.error("Try another port: npm run watch -- --port 8766");
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  const bound = server.address();
  const actualPort = typeof bound === "object" && bound ? bound.port : port;
  console.log(`\n  3D Replay Lab running at:`);
  console.log(`  http://127.0.0.1:${actualPort}/\n`);
  if (hasLocalSim) {
    console.log("  Loaded your local controller vs Fixed starter (from `npm run sim`).");
  } else if (hasPair0) {
    console.log("  Loaded sample rush-hour city (disrupted vs ordinary). Drag & drop any .trpl file to compare.");
  }
});

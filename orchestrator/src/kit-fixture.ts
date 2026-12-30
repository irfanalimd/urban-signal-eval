/** Real participant-kit test fixtures for Broker.worker_test() and replayWorkerSwap().
 * Copies the kit + worktree overlay into an isolated temp dir so neither the lead
 * workspace nor the worker's reviewed worktree is ever mutated during fixture execution.
 */
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { check } from "./budget.js";

const execFileAsync = promisify(execFile);

export type KitFixture = (worktreePath: string) => Promise<{ exitCode: number; stdout: string }>;

const MODULES = ["M1", "M2", "M3", "M4"] as const;

async function runNode(cwd: string, args: string[], timeoutMs = 30_000): Promise<{ exitCode: number; stdout: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_NO_WARNINGS: "1" },
    });
    return { exitCode: 0, stdout: (stdout + "\n" + stderr).trim() };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    const out = [e.stdout ?? "", e.stderr ?? "", e.message ?? ""].filter(Boolean).join("\n").trim();
    return { exitCode, stdout: out };
  }
}

function overlayWorktree(kitDir: string, worktreePath: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "traffic-kit-fixture-"));
  try {
    for (const item of ["package.json", "tsconfig.json", "eval.json", "src", "runtime", "test"]) {
      const src = join(kitDir, item);
      if (existsSync(src)) cpSync(src, join(scratch, item), { recursive: true });
    }
    const nm = join(kitDir, "node_modules");
    check(existsSync(nm), "kit node_modules missing; run npm ci --ignore-scripts first");
    symlinkSync(nm, join(scratch, "node_modules"), "dir");

    for (const sub of ["src", "test"]) {
      const wSub = join(worktreePath, sub);
      if (!existsSync(wSub)) continue;
      for (const name of readdirSync(wSub)) {
        if (sub === "src" && name === "types.ts") continue;
        cpSync(join(wSub, name), join(scratch, sub, name));
      }
    }
    return scratch;
  } catch (err) {
    rmSync(scratch, { recursive: true, force: true });
    throw err;
  }
}

export function createKitFixtures(kitDir: string): Map<string, KitFixture> {
  const root = resolve(kitDir);
  check(existsSync(join(root, "test/conformance.mjs")), "invalid participant kit directory");
  const tscBin = join(root, "node_modules/typescript/bin/tsc");
  check(existsSync(tscBin), "kit typescript compiler missing");

  const runOverlay = async (
    worktreePath: string,
    fn: (scratch: string) => Promise<{ exitCode: number; stdout: string }>,
  ) => {
    const scratch = overlayWorktree(root, worktreePath);
    try {
      return await fn(scratch);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  const map = new Map<string, KitFixture>();
  map.set("typecheck", worktreePath =>
    runOverlay(worktreePath, scratch => runNode(scratch, [tscBin, "--noEmit"])),
  );
  for (const mod of MODULES) {
    map.set(`conformance:${mod}`, worktreePath =>
      runOverlay(worktreePath, async scratch => {
        const checkRes = await runNode(scratch, [tscBin, "--noEmit"]);
        if (checkRes.exitCode !== 0) return checkRes;
        const lintRes = await runNode(scratch, ["runtime/lint.mjs"]);
        if (lintRes.exitCode !== 0) return lintRes;
        return runNode(scratch, ["test/conformance.mjs", mod]);
      }),
    );
  }
  map.set("conformance:all", worktreePath =>
    runOverlay(worktreePath, async scratch => {
      const checkRes = await runNode(scratch, [tscBin, "--noEmit"]);
      if (checkRes.exitCode !== 0) return checkRes;
      const lintRes = await runNode(scratch, ["runtime/lint.mjs"]);
      if (lintRes.exitCode !== 0) return lintRes;
      return runNode(scratch, ["test/conformance.mjs"]);
    }),
  );
  return map;
}

// A submission is plain source. Never package an executable or a directory tree.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const task = JSON.parse(await readFile(new URL("../eval.json", import.meta.url), "utf8"));
const files = Object.values(task.entrypoints).sort();
const sha = data => createHash("sha256").update(data).digest("hex");

export async function makeSubmission(src = "src") {
  if (!(await lstat(src)).isDirectory()) throw Error("Expected a direct src directory.");
  const names = (await readdir(src)).sort();
  const expected = [...files, "types.ts"].sort();
  if (names.length !== expected.length || names.some((n, i) => n !== expected[i])) {
    throw Error("Keep exactly the five controller files and types.ts in src.");
  }

  let size = 0;
  const digest = createHash("sha256");
  const controller = {};
  for (const name of [...files, "types.ts"]) {
    const path = join(src, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw Error("Use regular files without links.");
    size += stat.size;
    if (size > task.limits.sourceBytes) throw Error("The source exceeds 256 KiB.");
    const data = await readFile(path);
    if (data.length !== stat.size || data.includes(0)) throw Error("Invalid source file.");
    if (name === "types.ts") {
      if (sha(data) !== task.typesSha256) throw Error("Restore the original src/types.ts before submitting.");
      digest.update(data);
    } else {
      // Preserve every byte including an optional UTF-8 BOM.
      controller[name] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
      digest.update(name).update("\0").update(data).update("\0");
    }
  }
  return {
    format: task.submissionFormat,
    version: task.version,
    wire: task.wire,
    sourceSha256: digest.digest("hex"),
    files: controller,
  };
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 2) throw Error("Use npm run submit without arguments.");
    const submission = await makeSubmission();
    const tmp = ".submission-" + randomUUID();
    const dest = "submission.json";
    await writeFile(tmp, JSON.stringify(submission) + "\n", {mode: 0o600, flag: "wx"});
    try {
      await rename(tmp, dest);
    } finally {
      await unlink(tmp).catch(() => {});
    }
    console.log("Wrote", dest, "with five source files. SHA-256", submission.sourceSha256);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

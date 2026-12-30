import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { check } from "./budget.js";

const TYPES = "src/types.ts";
const LIMIT = 256 * 1024;
type Files = Map<string, Buffer>;
export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function exists(path: string) { return lstatSync(path,{throwIfNoEntry:false}); }

function directory(path: string) {
  check(exists(path)?.isDirectory() && realpathSync(path) === resolve(path), "unsafe directory");
}

// All accepted ticket paths have a single directory component.
function read(root: string, file: string): Buffer | undefined {
  directory(root);
  const path = join(root,file);
  if (!exists(dirname(path))) return;
  directory(dirname(path));
  const stat = exists(path);
  if (!stat) return;
  check(stat.isFile() && stat.nlink === 1 && stat.size <= LIMIT, "unsafe file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const after = fstatSync(fd);
    check(after.ino === stat.ino && after.dev === stat.dev && after.nlink === 1, "file changed");
    const bytes = readFileSync(fd);
    check(bytes.length <= LIMIT && !bytes.includes(0) && Buffer.from(bytes.toString()).equals(bytes),
      "oversized or non-text file");
    return bytes;
  } finally { closeSync(fd); }
}

function same(a?: Buffer,b?: Buffer) { return a === b || (!!a && !!b && a.equals(b)); }

function git(repo: string, args: string[], input?: Buffer | string) {
  // No lead hooks, index, attributes, config or history are imported.
  return execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],{
    cwd:repo, input, encoding:"utf8", maxBuffer: 2*1024*1024, timeout:10000,
    env: { PATH:"/usr/bin:/bin", GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null",
      GIT_AUTHOR_NAME:"Broker", GIT_AUTHOR_EMAIL:"broker@localhost",
      // Content-addressed fixture commits must not depend on local time or timezone.
      GIT_AUTHOR_DATE:"2000-01-01T00:00:00Z", GIT_COMMITTER_DATE:"2000-01-01T00:00:00Z",
      GIT_COMMITTER_NAME:"Broker", GIT_COMMITTER_EMAIL:"broker@localhost" },
    stdio:["pipe","pipe","pipe"],
  });
}

function tree(repo: string, files: Files) {
  git(repo,["read-tree","--empty"]);
  for (const [path,bytes] of files) {
    const blob = git(repo,["hash-object","-w","--stdin"],bytes).trim();
    git(repo,["update-index","--add","--cacheinfo","100644,"+blob+","+path]);
  }
  return git(repo,["write-tree"]).trim();
}

export interface Patch {
  patch: string;
  touchedFiles: string[];
  boundaryViolation: boolean;
  digest: string;
}

export class Workspace {
  readonly worktreePath: string;
  readonly baseTreeSha: string;
  readonly #base = new Map<string,Buffer>();
  readonly #repo: string;
  readonly #root: string;
  readonly #gitfile: Buffer;
  readonly #commit: string;
  #accepted?: Files;

  constructor(private lead: string, state: string, private owned: readonly string[]) {
    check(
      owned.every(
        path =>
          /^(src\/[a-zA-Z][a-zA-Z0-9_.-]{0,95}\.ts|test\/[a-zA-Z][a-zA-Z0-9_.-]{0,95}\.(?:ts|mjs))$/.test(path)
          && path !== TYPES && !path.includes(".."),
      ),
      "unsafe path",
    );
    directory(lead);
    directory(state);
    check(!resolve(state).startsWith(resolve(lead)+"/") && resolve(state)!==resolve(lead),
      "state must be outside lead workspace");
    for (const path of [TYPES,...owned]) {
      const contents = read(lead,path);
      if (contents) this.#base.set(path,contents);
    }
    check(this.#base.has(TYPES), "missing immutable types");
    this.#root = mkdtempSync(join(state,"ticket-"));
    this.#repo = join(this.#root,"snapshot.git");
    this.worktreePath = join(this.#root,"checkout");
    try {
      mkdirSync(this.#repo,{mode:0o700});
      git(this.#repo,["init","-q","--bare"]);
      this.baseTreeSha = tree(this.#repo,this.#base);
      this.#commit = git(this.#repo,["commit-tree",this.baseTreeSha,"-m","owned snapshot"]).trim();
      git(this.#repo,["worktree","add","-q","--detach",this.worktreePath,this.#commit]);
      this.#gitfile = read(this.worktreePath,".git")!;
    } catch (err) {
      this.remove();
      throw err;
    }
  }

  #capture() {
    const root = this.worktreePath;
    directory(root);
    check(same(read(root,".git"),this.#gitfile),"changed git metadata");
    const allowed = [...this.owned,TYPES];
    for (const dir of readdirSync(root)) {
      if (dir === ".git") continue;
      check(allowed.some(f=>dirname(f)===dir),"unowned directory");
      directory(join(root,dir));
      for (const name of readdirSync(join(root,dir))) {
        check(allowed.includes(dir+"/"+name),"unowned file");
      }
    }
    const files: Files = new Map();
    for (const path of allowed) {
      const bytes = read(root,path);
      check(bytes, "missing owned file");
      if (path === TYPES) check(same(bytes,this.#base.get(TYPES)), "changed immutable types");
      files.set(path,bytes);
    }
    check([...files.values()].reduce((n,b)=>n+b.length,0) <= LIMIT,"oversized submission");
    return files;
  }

  #diff(files: Files) {
    const after = tree(this.#repo,files);
    const patch = git(this.#repo,["diff-tree","-p","--no-ext-diff","--no-renames",
      this.baseTreeSha,after]);
    const touchedFiles = this.owned.filter(path=>!same(files.get(path),this.#base.get(path)));
    return {patch,touchedFiles,digest:hash(patch),boundaryViolation:false,after};
  }

  inspect(): Patch {
    try {
      const {patch,touchedFiles,digest,boundaryViolation} = this.#diff(this.#capture());
      return {patch,touchedFiles,digest,boundaryViolation};
    } catch {
      // Never read, hash or return the contents of a prohibited path.
      return {patch:"",touchedFiles:[],digest:hash("boundary violation"),boundaryViolation:true};
    }
  }

  accept(expected: string) {
    const files = this.#capture();
    const {digest,touchedFiles,after} = this.#diff(files);
    check(digest === expected, "worker patch changed after review");
    check(touchedFiles.length,"empty worker patch");
    const conflicts = () => [TYPES,...this.owned].filter(path =>
      !same(read(this.lead,path),this.#base.get(path)));
    const conflictFiles = conflicts();
    if (conflictFiles.length) return {applied:false,appliedCommitSha:null,conflictFiles};

    // Keep the provenance commit in the ticket's private repository. Never stage or
    // commit changes to the lead's actual index. Preflight the entire patch first.
    const appliedCommitSha = git(this.#repo,["commit-tree",after,"-p",this.#commit,
      "-m","accepted patch"]).trim();
    git(this.#repo,["update-ref","refs/heads/accepted",appliedCommitSha]);
    const staged = new Map<string,string>();
    const applied: string[] = [];
    try {
      for (const path of touchedFiles) {
        const parent = dirname(join(this.lead,path));
        if (!exists(parent)) mkdirSync(parent);
        directory(parent);
        const tempDir = mkdtempSync(join(parent,".accept-"));
        staged.set(path,tempDir);
        writeFileSync(join(tempDir,"next"),files.get(path)!,{flag:"wx"});
      }
      check(!conflicts().length,"lead changed during acceptance");
      for (const [path,tempDir] of staged) {
        renameSync(join(tempDir,"next"),join(this.lead,path));
        applied.push(path);
      }
      this.#accepted = files;
      return {applied:true,appliedCommitSha,conflictFiles:[] as string[]};
    } catch (err) {
      for (const path of applied.reverse()) {
        const before = this.#base.get(path);
        if (!before) rmSync(join(this.lead,path));
        else {
          const backup = join(staged.get(path)!,"previous");
          writeFileSync(backup,before,{flag:"wx"});
          renameSync(backup,join(this.lead,path));
        }
      }
      throw err;
    } finally {
      for (const dir of staged.values()) rmSync(dir,{recursive:true,force:true});
    }
  }

  exportBaseFiles(): Map<string, Buffer> {
    return new Map(Array.from(this.#base.entries(), ([k, v]) => [k, Buffer.from(v)]));
  }

  rescued() {
    const files = this.#accepted;
    check(files,"ticket was not accepted");
    return this.owned.some(path=>!same(read(this.lead,path),files.get(path)));
  }

  remove() { rmSync(this.#root,{recursive:true,force:true}); }
}

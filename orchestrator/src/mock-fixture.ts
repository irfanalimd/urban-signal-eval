/** Small synthetic, JS-compatible TypeScript fixture. No candidate or examiner dependency. */
import {createServer} from "node:http";
import {join} from "node:path";
import {readFileSync} from "node:fs";
import {check} from "./budget.js";
import {hash} from "./workspace.js";

export const TASKS = [
  {module:"M1", file:"telemetry", goal:"Decay an initial confidence of 1 by exp(-0.35*n) after n stale ticks.",
    expression:"Math.exp(-0.35 * n)", cases:[[0,1],[2,Math.exp(-0.7)],[3,Math.exp(-1.05)]]},
  {module:"M2", file:"transit", goal:"Return extra riders beyond the driver for n bus occupants.",
    expression:"n - 1", cases:[[30,29],[42,41],[54,53]]},
  {module:"M3", file:"topology", goal:"Return 1 for a pinch at per-lane capacity n <= 15, otherwise 0.",
    expression:"n <= 15 ? 1 : 0", cases:[[14,1],[15,1],[16,0]]},
  {module:"M4", file:"safety", goal:"Return the remaining seconds of a 45 second green at age n, clamped to 0.",
    expression:"Math.max(0, 45 - n)", cases:[[0,45],[42,3],[50,0]]},
  {module:"M5", file:"policy", goal:"Return 30 seconds for even phases n and 15 seconds for odd phases.",
    expression:"n % 2 === 0 ? 30 : 15", cases:[[0,30],[1,15],[2,30],[3,15]]},
] as const;
export type Task = typeof TASKS[number];
export const sourcePath = (task: Task) => "src/" + task.file + ".ts";
export const fixtureCmd = (task: Task) => "check-" + task.module;
export const brief = (task: Task) => [
  task.module,task.goal,"Edit only " + sourcePath(task) + ". Preserve the default numeric function.",
  "Keep src/types.ts unchanged. Fixture " + fixtureCmd(task) + ".",
].join(" ");
const source = (expr: string) => "export default (n = 0) => " + expr + ";\n";
const badFirstPass = source("n");
export const starter = new Map<string,string>([
  ["src/types.ts","export type SignalRule = (n: number) => number;\n"],
  ...TASKS.map(task => [sourcePath(task),source("0")] as const),
]);

export function taskPacket(lead: string) {
  return {
    job:"plan",
    instructions:TASKS.map(brief),
    examples:TASKS.map(t => t.cases),
    starter:Object.fromEntries([...starter.keys()].map(path =>
      [path,readFileSync(join(lead,path),"utf8")])),
  };
}

export function implementationPacket(task: Task, dir: string, feedback?: string) {
  return {
    job:"code",module:task.module,brief:brief(task),examples:task.cases,feedback,
    types:readFileSync(join(dir,"src/types.ts"),"utf8"),
    current:readFileSync(join(dir,sourcePath(task)),"utf8"),
  };
}

export function fingerprint(dir: string) {
  const files = Object.fromEntries([...starter.keys()].sort().map(path => [path,hash(readFileSync(join(dir,path)))]));
  return {sha256:hash(JSON.stringify(files)),files};
}

export function fixture(task: Task) {
  return async (dir: string) => {
    const file = readFileSync(join(dir,sourcePath(task)),"utf8");
    // Execute only the exact built-in scripts. This fixture cannot evaluate arbitrary source files.
    const script = [source(task.expression),badFirstPass,source("0")].find(code => code === file);
    check(script,"unexpected mock source");
    const {default: rule} = await import("data:text/javascript;base64,"+Buffer.from(script).toString("base64"));
    for (const [n,expected] of task.cases) {
      if (Math.abs(rule(n) - expected) > 1e-12) {
        return {exitCode:1,stdout:"n="+n+" expected "+expected+", got "+rule(n)};
      }
    }
    return {exitCode:0,stdout:task.module+" passed "+task.cases.length+" examples"};
  };
}

/** A fixed script, served only on an ephemeral loopback port. It has no network client. */
export async function mockProvider() {
  const server = createServer(async (req,res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const {model,input} = JSON.parse(raw.toString());
      check(req.url === "/v1/responses","unknown endpoint");
      const role = req.headers["x-eval-role"];
      let code: string;
      if (input.job === "plan") {
        check(role === "lead" && JSON.stringify(input.starter) === JSON.stringify(Object.fromEntries(starter)),
          "bad lead input");
        code = JSON.stringify(input.instructions);
      } else {
        const task = TASKS.find(t => t.module === input.module);
        check(task && input.brief === brief(task),"unknown task");
        check(role === "lead" || role === "worker:" + task.module,"misrouted worker");
        check(input.types === starter.get("src/types.ts") &&
          input.current === (input.feedback ? badFirstPass : starter.get(sourcePath(task))),"bad checkout");
        code = task.module === "M2" && !input.feedback ? badFirstPass : source(task.expression);
      }
      const usage = {
        input_tokens:64 + Math.ceil(raw.length / 4),input_tokens_details:{cached_tokens:32},
        output_tokens:24 + Math.ceil(code.length / 4),output_tokens_details:{reasoning_tokens:16},
      };
      res.writeHead(200, {"content-type":"text/event-stream"});
      res.write("data: " + JSON.stringify({type:"response.output_text.delta",delta:code}) + "\n\n");
      res.end("data: " + JSON.stringify({type:"response.completed",response:{model,usage}}) + "\n\n");
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
  await new Promise<void>((resolve,reject) => {
    server.once("error",reject);
    server.listen(0,"127.0.0.1",resolve);
  });
  const addr = server.address();
  check(addr && typeof addr !== "string","mock provider unavailable");
  return {
    url:"http://127.0.0.1:"+addr.port,
    close:() => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

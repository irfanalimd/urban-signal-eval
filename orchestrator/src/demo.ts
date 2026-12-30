import {lstatSync,writeFileSync} from "node:fs";
import {parseArgs} from "node:util";
import {runMockBlock} from "./mock-block.js";

try {
  const {values} = parseArgs({options:{
    block:{type:"string",default:"0"},out:{type:"string"},help:{type:"boolean",short:"h"},
  }});
  if (values.help) {
    console.log("Usage: npm run --silent demo -- [--block 0] [--out new-file.json]\n"+
      "Rotate three matched mock arms. No keys or spend. Defaults to JSON on stdout.");
  } else {
    if (!/^\d+$/.test(values.block)) throw new Error("--block requires a nonnegative integer");
    if (values.out !== undefined && lstatSync(values.out,{throwIfNoEntry:false})) {
      throw new Error("EEXIST: report destination already exists");
    }
    const report = await runMockBlock(Number(values.block));
    const json = JSON.stringify(report,null,2)+"\n";
    if (values.out !== undefined) writeFileSync(values.out,json,{flag:"wx",mode:0o600});
    else process.stdout.write(json);
    if (report.status !== "complete") process.exitCode = 1;
  }
} catch (err) {
  process.stderr.write(JSON.stringify({origin:"mock",status:"error",actualSpendUsd:0,
    error:err instanceof Error ? err.message : "unknown_error"})+"\n");
  process.exitCode = 1;
}

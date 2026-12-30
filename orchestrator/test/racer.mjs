import { parentPort, workerData } from "node:worker_threads";
import { Budget } from "../dist/budget.js";

const {file,limits,id} = workerData;
const budget = new Budget(file,limits);
parentPort.once("message",()=>{
  try {
    budget.reserve(id,"lead",0.5);
    parentPort.postMessage("reserved");
  } catch(err) {
    parentPort.postMessage(err.message);
  } finally {
    budget.close();
  }
});
parentPort.postMessage("ready");

import { startReplayLab } from "./replay-lab.js";
import { startTmcConsole } from "./tmc.js";

const params = new URLSearchParams(location.search);
const mode = params.get("mode") ?? "replay";
const deterministic = params.get("deterministic") === "1" || mode === "tmc";

const topbar = document.getElementById("topbar")!;
const paneA = document.getElementById("paneA")!;
const paneB = document.getElementById("paneB")!;
const labelA = document.getElementById("labelA")!;
const labelB = document.getElementById("labelB")!;
const overlay = document.getElementById("overlay")!;
const drawer = document.getElementById("drawer")!;
const dock = document.getElementById("dock")!;
const scoreModal = document.getElementById("scoreModal")!;

if (mode === "tmc") {
  void startTmcConsole(paneA, overlay, dock, scoreModal, topbar, drawer, deterministic).catch(err => {
    console.error(err);
    topbar.textContent = "Unable to start the console. Check the local game host and WebGL 2 support, then reload.";
  });
} else {
  startReplayLab(paneA, paneB, labelA, labelB, overlay, drawer, dock, topbar, deterministic);
}

import { parentPort, workerData } from "node:worker_threads";
import { createMobileCaptureSupervisor } from "../src/recording/supervisor";
import { fixtureAt } from "./capture-fixture";

const root: unknown = workerData;
if (typeof root !== "string" || !parentPort) throw Error("invalid worker");
const capture = createMobileCaptureSupervisor(fixtureAt(root));
parentPort.postMessage({
  pid: process.pid,
  report: await capture.recoverInterruptedSessions(),
});

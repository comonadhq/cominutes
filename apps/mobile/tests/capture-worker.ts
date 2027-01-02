import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { createMobileCaptureSupervisor } from "../src/recording/supervisor";
import { fixtureAt } from "./capture-fixture";
import { silence } from "./synthetic-opus";

const input: unknown = workerData;
if (
  typeof input !== "object" ||
  !input ||
  !("root" in input) ||
  typeof input.root !== "string" ||
  !("phase" in input) ||
  (input.phase !== "startup" && input.phase !== "recording") ||
  !parentPort
)
  throw Error("invalid worker");
const port = parentPort;
const deps = fixtureAt(input.root);
const capture = createMobileCaptureSupervisor(deps);
async function pause() {
  port.postMessage({ pid: process.pid, phase: inputPhase });
  await once(port, "message");
}
const inputPhase = input.phase;
const promote = deps.storage.promoteExclusive;
if (inputPhase === "startup")
  deps.storage.promoteExclusive = async (temp, final) => {
    if (temp.endsWith("mobile-session.json.tmp")) await pause();
    await promote(temp, final);
  };
const started = await capture.start("active");
if (!started.ok) throw Error(started.error);
const flushed = await deps.flush(silence(1));
if (!flushed.ok) throw Error(flushed.error);
if (inputPhase === "recording") await pause();
port.postMessage(await capture.stopAndSeal());

import { createRoot } from "react-dom/client";
import { App } from "./App";
import type { Posting } from "./meeting";
import hub from "../../../formal/HubHandover.tla?raw";
import workers from "../../../formal/WorkerFencing.tla?raw";
import barrier from "../../../formal/LocalOnlyBarrier.tla?raw";
import "./style.css";
declare const __POSTINGS__: readonly Posting[];
const root = document.getElementById("root");
if (!root) throw new Error("Missing page root");
createRoot(root).render(
  <App
    index={__POSTINGS__}
    models={[
      {
        name: "HubHandover",
        source: hub,
        meaning: "At most one device holds the Vault Hub role at a time.",
        rules: ["SingleHub"],
      },
      {
        name: "WorkerFencing",
        source: workers,
        meaning:
          "A worker can commit only with the current epoch and fencing token.",
        rules: ["NoStaleCommit"],
      },
      {
        name: "LocalOnlyBarrier",
        source: barrier,
        meaning:
          "A downgrade stops new cloud dispatches. Once pending tombstones drain, LocalOnly and HubMcpOnly leave no mirrored copy.",
        rules: ["NoPostDowngradeDispatch", "LocalOnlyOrHubMcpNeverMirrored"],
      },
    ]}
  />,
);

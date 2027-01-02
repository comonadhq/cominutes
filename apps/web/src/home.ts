import { DatabaseSync } from "node:sqlite";
import type { HomeData } from "./App";
import { buildIndex } from "./search-index";
import hub from "../../../formal/HubHandover.tla" with { type: "text" };
import workers from "../../../formal/WorkerFencing.tla" with { type: "text" };
import barrier from "../../../formal/LocalOnlyBarrier.tla" with { type: "text" };

function buildPostings() {
  const db = new DatabaseSync(":memory:");
  try {
    return buildIndex(db);
  } finally {
    db.close();
  }
}

export function loadHome(): HomeData {
  return {
    index: buildPostings(),
    models: [
      {
        name: "HubHandover",
        title: "Only one hub at a time",
        source: hub,
        meaning: "At most one device holds the Vault Hub role at a time.",
        rules: ["SingleHub"],
      },
      {
        name: "WorkerFencing",
        title: "Outdated work can’t be saved",
        source: workers,
        meaning:
          "A background worker can save results only while it holds the current permission.",
        rules: ["NoStaleCommit"],
      },
      {
        name: "LocalOnlyBarrier",
        title: "Private recordings stay off the cloud",
        source: barrier,
        meaning:
          "Making a recording private stops new cloud transfers. Once pending deletions finish, no cloud copy remains.",
        rules: ["NoPostDowngradeDispatch", "LocalOnlyOrHubMcpNeverMirrored"],
      },
    ],
  };
}

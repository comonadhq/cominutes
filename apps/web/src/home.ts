import type { HomeData } from "./App";
import type { Posting } from "./meeting";
import hub from "../../../formal/HubHandover.tla?raw";
import workers from "../../../formal/WorkerFencing.tla?raw";
import barrier from "../../../formal/LocalOnlyBarrier.tla?raw";

declare const __POSTINGS__: readonly Posting[];

export const home: HomeData = {
  index: __POSTINGS__,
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

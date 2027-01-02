import type {
  WireStageInferencePolicy,
  WireVisibility,
} from "@cominutes/contracts";
import type { MobileCaptureState } from "../recording/types";
import type { MobileTheme } from "../theme";

export type Meeting = {
  readonly id: string;
  readonly title: string;
  readonly durationMs: number;
  readonly offsetMs?: number;
  readonly visibility?: WireVisibility;
  readonly inferencePolicy?: WireStageInferencePolicy;
};

export type SearchTranscripts = (text: string) => ReadonlySet<string>;

export function filterMeetings(
  meetings: readonly Meeting[],
  query: string,
  search?: SearchTranscripts,
  visibility?: WireVisibility,
) {
  const text = query.trim().normalize("NFC").toLowerCase();
  const hits = text ? search?.(text) : undefined;
  return meetings.filter(
    (meeting) =>
      (visibility === undefined ||
        (meeting.visibility ?? "LocalOnly") === visibility) &&
      (meeting.title.normalize("NFC").toLowerCase().includes(text) ||
        hits?.has(meeting.id)),
  );
}

export function formatOffset(ms: number) {
  const seconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(seconds / 3600);
  const mm = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");
  return (hours > 0 ? hours + ":" : "") + mm + ":" + ss;
}

export function policyPills(
  theme: MobileTheme,
  policy: Pick<Meeting, "visibility" | "inferencePolicy"> = {},
) {
  return [
    { label: "Visibility", ...theme.visibility(policy.visibility) },
    { label: "Inference", ...theme.inference(policy.inferencePolicy) },
  ];
}

export function waveformBars(samples: readonly number[]) {
  return samples
    .slice(-32)
    .map((level) =>
      Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0,
    );
}

type Phase = MobileCaptureState["kind"];

export function recordTrigger(phase: Phase): {
  action: "start" | "stop" | "pending";
  label: string;
  disabled: boolean;
} {
  switch (phase) {
    case "Idle":
    case "Sealed":
    case "Failed":
      return { action: "start", label: "Record", disabled: false };
    case "Starting":
      return { action: "pending", label: "Starting…", disabled: true };
    case "Recording":
      return { action: "stop", label: "Stop and save", disabled: false };
    default: {
      const unhandled: never = phase;
      return unhandled;
    }
  }
}

export function notificationActions(phase: Phase) {
  const { action, label } = recordTrigger(phase);
  return action === "stop" ? [{ action, label }] : [];
}

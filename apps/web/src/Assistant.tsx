import { useState } from "react";
import { Icon } from "./Icon";
import { Status } from "./Status";
const requests = [
  {
    prompt: "Draft in Gmail",
    app: "Gmail",
    citation: "00:05",
    answer: "The team agreed to a staged rollout.",
    body: "Draft to the product team • We’ll start rolling out the dashboard on Friday.",
  },
  {
    prompt: "Invite via Calendar",
    app: "Calendar",
    citation: "00:15",
    answer: "Maya will bring adoption numbers to the next review.",
    body: "Invite Maya • Dashboard adoption review, next Monday at 10 am.",
  },
  {
    prompt: "Create Linear issue",
    app: "Linear",
    citation: "00:10",
    answer: "You committed to a Thursday handoff.",
    body: "New issue in Design • Send dashboard assets to engineering by Thursday afternoon.",
  },
  {
    prompt: "Open GitHub issue",
    app: "GitHub",
    citation: "00:05",
    answer: "The launch starts on Friday.",
    body: "Dashboard rollout • Track the staged release starting on Friday.",
  },
];
type Request = (typeof requests)[number];
export function Assistant() {
  const [request, ask] = useState<Request | null>(null);
  const [audit, record] = useState<string[]>([]);
  function decide(action: "rejected" | "dispatched") {
    if (!request) return;
    record([request.app + " · " + action, ...audit]);
    ask(null);
  }
  return (
    <div className="card blockpad">
      <Status release="planned" />
      <h3>Review every handoff.</h3>
      <p>
        The meeting assistant cites its sources. It asks before a draft, invite
        or issue sends meeting details outside your vault.{" "}
        <code className="ident">ExternalMcp</code>
      </p>
      <div className="controls">
        {requests.map((r) => (
          <button
            key={r.app}
            disabled={request !== null}
            onClick={() => ask(r)}
          >
            {r.prompt}
          </button>
        ))}
      </div>
      {request && (
        <div className="approval">
          <p>
            {request.answer} <code>Product sync · {request.citation}</code>
          </p>
          <h4>Approve {request.app} request?</h4>
          <p>{request.body}</p>
          <p className="caution">
            <Icon name="lock" size={14} /> LocalOnly taint warning. Approval
            would share the text above with {request.app}.
          </p>
          <div className="controls">
            <button onClick={() => decide("rejected")}>Reject</button>
            <button className="primary" onClick={() => decide("dispatched")}>
              Approve
            </button>
          </div>
        </div>
      )}
      <pre aria-live="polite">
        api_audit_log · simulation{"\n"}
        {audit.length ? audit.join("\n") : "No external calls"}
      </pre>
    </div>
  );
}

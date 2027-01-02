import { useState } from "react";
import { Icon } from "./Icon";

const query = { text: "launch", limit: 5 };
const operation = "searchTranscripts";
const doors = [
  {
    name: "Desktop",
    owner: true,
    tip: "On Mac, press ⌘ K and enter “launch”. Select a hit to jump to its audio.",
    sample: JSON.stringify({ operation, query }, null, 2),
  },
  {
    name: "Mobile",
    owner: true,
    tip: "Native Expo preview. Search for “launch” and tap a result to play that moment.",
    sample: JSON.stringify({ operation, query }, null, 2),
  },
  {
    name: "CLI",
    owner: true,
    tip: "Run the local CLI against your vault. Use JSON output in a script.",
    sample: `cominutes search "${query.text}" --limit ${query.limit} --json`,
  },
  {
    name: "HTTP /v1",
    owner: false,
    tip: "Scoped API preview. The search request body uses the same text and limit fields.",
    sample: JSON.stringify(query, null, 2),
  },
  {
    name: "OAuth 2.1 MCP",
    owner: false,
    tip: "Tool call preview for OpenAI, Anthropic and Cursor via /mcp. OAuth 2.1 with PKCE grants scoped access.",
    sample: JSON.stringify(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: operation, arguments: query },
      },
      null,
      2,
    ),
  },
] as const;
type Door = (typeof doors)[number];
function Example({ door }: { door: Door }) {
  const [label, status] = useState("Copy");
  async function copy() {
    try {
      await navigator.clipboard.writeText(door.sample);
      status("Copied");
    } catch {
      status("Select text to copy");
    }
  }
  return (
    <div className="split">
      <div className="blockpad">
        <h3>{door.name}</h3>
        <p>{door.tip}</p>
        <h4 className="mt-6">
          {door.owner ? "Owner controls available" : "Owner controls blocked"}
        </h4>
        <p>
          {door.owner
            ? "The vault owner can delete recordings, change policies and export the vault."
            : "Read-only by default. No delete, secret, voiceprint or privacy downgrade tools."}
        </p>
      </div>
      <div className="blockpad codebox">
        <div className="flex items-center justify-between gap-2">
          <code>vault:read</code>
          <button onClick={copy}>
            <Icon name="copy" size={14} />
            {label}
          </button>
        </div>
        <pre>{door.sample}</pre>
      </div>
    </div>
  );
}
export function Doors() {
  const [door, select] = useState<Door>(doors[0]);
  return (
    <div className="card">
      <div className="tabs controls">
        {doors.map((d) => (
          <button
            key={d.name}
            aria-pressed={door === d}
            onClick={() => select(d)}
          >
            {d.name}
          </button>
        ))}
      </div>
      <Example door={door} key={door.name} />
    </div>
  );
}

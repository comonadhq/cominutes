import { useState } from "react";
import { Icon } from "./Icon";
import { formal } from "./links";
import { Status } from "./Status";

export type TextPolicy = { cloud: boolean; onToggle: () => void };
export type Model = {
  name: string;
  title: string;
  meaning: string;
  source: string;
  rules: readonly string[];
};
const tiers = [
  "LocalOnly",
  "HubMcpOnly",
  "CloudMirrorEncrypted",
  "CloudMirrorPlaintext",
] as const;
type Tier = (typeof tiers)[number];
const visibility: Record<Tier, { label: string; summary: string }> = {
  LocalOnly: {
    label: "Private",
    summary:
      "Stays on your devices and your own hub. AI assistants can’t read it and nothing is copied to the cloud.",
  },
  HubMcpOnly: {
    label: "Through my hub",
    summary:
      "Assistants you’ve approved can read it through your own hub. Nothing is copied to the cloud.",
  },
  CloudMirrorEncrypted: {
    label: "Encrypted copy",
    summary:
      "An encrypted copy goes to the cloud. Only your devices, or a connector you run, can decrypt it.",
  },
  CloudMirrorPlaintext: {
    label: "Readable copy",
    summary:
      "A readable copy of the text goes to the cloud. Approved assistants can read it while your hub is off.",
  },
};
function nextTier(current: Tier) {
  return tiers[tiers.indexOf(current) + 1] ?? "LocalOnly";
}

export function Privacy({ cloud, onToggle }: TextPolicy) {
  const [audio, allow] = useState(false);
  const [tier, change] = useState<Tier>("LocalOnly");
  const mirror =
    tier === "CloudMirrorEncrypted" || tier === "CloudMirrorPlaintext";
  return (
    <div className="card">
      <div className="split">
        <div className="blockpad">
          <Status release="first" />
          <h3>
            <Icon name="lock" />
            Where AI runs
          </h3>
          {[
            {
              label: "Audio Inference",
              active: audio,
              toggle: () => allow(!audio),
            },
            { label: "Text Inference", active: cloud, toggle: onToggle },
          ].map((row) => (
            <button
              key={row.label}
              className="policy"
              aria-label={row.label}
              aria-pressed={row.active}
              onClick={row.toggle}
            >
              {row.label}
              <span>
                <b>
                  {row.active ? "Cloud allowed" : "On this Mac"}
                  <code>{row.active ? "CloudAllowed" : "LocalOnly"}</code>
                </b>
                <i />
              </span>
            </button>
          ))}
          <div className="later">
            <Status release="planned" />
          </div>
          <button
            className="policy"
            aria-label="MCP Visibility"
            onClick={() => change(nextTier)}
          >
            <span>MCP Visibility</span>
            <span>
              <b>
                {visibility[tier].label}
                <code>{tier}</code>
              </b>
              <Icon name="arrow" size={14} />
            </span>
          </button>
          <p aria-live="polite">{visibility[tier].summary}</p>
        </div>
        <div className="blockpad meter" aria-live="polite">
          <h3>
            <Icon name="wave" />
            Simulated cloud traffic
          </h3>
          {[
            { label: "audio uploaded", active: audio, size: "12 MB" },
            { label: "text sent for inference", active: cloud, size: "8 KB" },
            {
              label:
                tier === "CloudMirrorEncrypted"
                  ? "mirrored as ciphertext"
                  : tier === "CloudMirrorPlaintext"
                    ? "mirrored as plaintext"
                    : "mirrored",
              active: mirror,
              size: "8 KB",
            },
          ].map((row) => (
            <div key={row.label}>
              <code>
                {row.active ? row.size : "0 B"} {row.label}
              </code>
              <div className="track">
                <i style={{ width: row.active ? "100%" : "0%" }} />
              </div>
            </div>
          ))}
          <p>
            {audio
              ? "Cloud speech services can receive audio."
              : "Cloud speech services are blocked."}{" "}
            {cloud
              ? "Text can go to a cloud model."
              : "Text stays on your Mac."}
          </p>
        </div>
      </div>
    </div>
  );
}

export function Models({ models }: { models: readonly Model[] }) {
  return (
    <div className="card models">
      <h3>
        <Icon name="shield" />
        Safety checks in TLA+
      </h3>
      <p>
        The TLC model checker tests these rules. Open a model to read its
        source, or{" "}
        <a className="inline-link" href={formal}>
          browse all the formal models
        </a>
        .
      </p>
      {models.map((model) => (
        <details key={model.name}>
          <summary>
            {model.title}
            <span>{[model.name, ...model.rules].join(" · ")}</span>
          </summary>
          <p>{model.meaning}</p>
          <pre tabIndex={0}>{model.source}</pre>
        </details>
      ))}
    </div>
  );
}

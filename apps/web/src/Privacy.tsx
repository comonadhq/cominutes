import { describeVisibilityTier } from "@cominutes/ui";
import { useState } from "react";
import { Icon } from "./Icon";

export type TextPolicy = { cloud: boolean; onToggle: () => void };
export type Model = {
  name: string;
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
function nextTier(current: Tier) {
  return tiers[tiers.indexOf(current) + 1] ?? "LocalOnly";
}

export function Privacy({
  cloud,
  onToggle,
  models,
}: TextPolicy & { models: readonly Model[] }) {
  const [audio, allow] = useState(false);
  const [tier, change] = useState<Tier>("LocalOnly");
  const mirror =
    tier === "CloudMirrorEncrypted" || tier === "CloudMirrorPlaintext";
  return (
    <div className="card">
      <div className="split">
        <div className="blockpad">
          <h3>
            <Icon name="lock" />
            Recording policies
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
                {row.active ? "CloudAllowed" : "LocalOnly"}
                <i />
              </span>
            </button>
          ))}
          <button
            className="policy"
            aria-label="MCP Visibility"
            onClick={() => change(nextTier)}
          >
            <span>MCP Visibility</span>
            <span>
              {tier}
              <Icon name="arrow" size={14} />
            </span>
          </button>
          <p aria-live="polite">{describeVisibilityTier(tier).summary}</p>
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
              ? "Cloud speech workers can receive audio."
              : "Cloud speech workers are blocked."}{" "}
            {cloud
              ? "Text can use a cloud model."
              : "Text inference stays local."}
          </p>
        </div>
      </div>
      <div className="models">
        <h3>
          <Icon name="shield" />
          Safety checks in TLA+
        </h3>
        <p>
          TLC checks these invariants within bounded models. Open a model to
          inspect the rules and the transitions they cover.
        </p>
        {models.map((model) => (
          <details key={model.name}>
            <summary>
              {model.name}
              <span>{model.rules.join(" · ")}</span>
            </summary>
            <p>{model.meaning}</p>
            <pre tabIndex={0}>{model.source}</pre>
          </details>
        ))}
      </div>
    </div>
  );
}

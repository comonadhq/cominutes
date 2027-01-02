import { useState } from "react";
type Speaker =
  { samples: 1 | 2; name: "Maya" } | { samples: 0; name: "Maya" | "Speaker 2" };
const initial: Speaker = { samples: 1, name: "Maya" };
export function People() {
  const [speaker, set] = useState<Speaker>(initial);
  const [keep, choose] = useState(true);
  const { name, samples } = speaker;
  return (
    <div className="card blockpad">
      <h3>Remember a voice, or forget it.</h3>
      <p>
        Confirm two samples before automatic labels begin. Voiceprints stay on
        your devices and self-hosted hub. Rule I4.2 excludes them from cloud
        data.
      </p>
      <div className="instrument">
        <span className="avatar blue">{name[0]}</span>
        <div>
          <strong>{name}</strong>
          <p aria-live="polite">
            {samples === 0
              ? "0 embeddings · DeleteVoiceprints synced"
              : samples === 1
                ? "1 confirmed sample · Suggest only"
                : "2 confirmed samples · Auto-label enabled"}
          </p>
        </div>
      </div>
      <code>
        Mac · {samples} &nbsp; iPhone · {samples} &nbsp; Hub · {samples}
      </code>
      <div className="controls">
        {samples === 1 && (
          <button onClick={() => set({ name: "Maya", samples: 2 })}>
            Confirm (2nd sample)
          </button>
        )}
        {samples === 0 ? (
          <button
            onClick={() => {
              set(initial);
              choose(true);
            }}
          >
            Reset example
          </button>
        ) : (
          <>
            <button aria-pressed={keep} onClick={() => choose(true)}>
              Keep names
            </button>
            <button aria-pressed={!keep} onClick={() => choose(false)}>
              Anonymise
            </button>
            <button
              onClick={() =>
                set({ name: keep ? "Maya" : "Speaker 2", samples: 0 })
              }
            >
              Delete Voiceprints
            </button>
          </>
        )}
      </div>
    </div>
  );
}

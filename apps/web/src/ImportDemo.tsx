import { useState } from "react";
import { Icon } from "./Icon";
import { Status } from "./Status";

const digest =
  "28352458e89d7adc9ee1a6c1a2e14475d13c88e98568abba4169bbe048420ade";
export async function verify(sample: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(sample),
  );
  return (
    Array.from(new Uint8Array(bytes), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("") === digest
  );
}
const messages = {
  ready: "No local backup yet",
  checking: "Verifying sample bytes…",
  error: "Verification failed. Device copy protected.",
  archive: "Archive saved without a device receipt",
  receipt: "Receipt matched to this device and session",
  confirm: "Remove the device copy?",
  deleted: "Device copy removed. Vault copy kept.",
};
type Stage = keyof typeof messages;
function Transfer({ ble }: { ble: boolean }) {
  const [stage, set] = useState<Stage>("ready");
  async function transfer() {
    set("checking");
    try {
      const valid = await verify("CoMinutes synthetic sample");
      set(valid ? (ble ? "receipt" : "archive") : "error");
    } catch {
      set("error");
    }
  }
  const verified =
    stage !== "ready" && stage !== "error" && stage !== "checking";
  return (
    <>
      <div className="instrument">
        <Icon name="wave" size={31} />
        <div>
          <strong>
            {ble ? "Plaud Note over Bluetooth" : "Plaud export archive"}
          </strong>
          {ble && <code className="ident">ProtocolV20</code>}
          <p aria-live="polite">{messages[stage]}</p>
        </div>
      </div>
      {verified && (
        <code className="success" title={digest}>
          SHA-256 verified · {digest.slice(0, 12)}…
        </code>
      )}
      <div className="controls">
        {stage === "confirm" ? (
          <>
            <button onClick={() => set("receipt")}>Cancel</button>
            <button onClick={() => set("deleted")}>Confirm delete</button>
          </>
        ) : (
          <>
            {verified ? (
              <button onClick={() => set("ready")}>Reset</button>
            ) : (
              <button disabled={stage === "checking"} onClick={transfer}>
                {ble ? "Pull recording" : "Import archive"}
              </button>
            )}
            <button
              className="guarded"
              disabled={stage !== "receipt"}
              onClick={() => set("confirm")}
            >
              Delete from device
            </button>
          </>
        )}
      </div>
    </>
  );
}
export function ImportDemo() {
  const [ble, select] = useState(true);
  return (
    <div className="card blockpad">
      <Status release="first" />
      <h3>Bring recordings home.</h3>
      <p>
        Pulling a recording leaves the original on the device. You can only
        delete it there after you confirm, and only with a verified backup and
        its matching receipt.
      </p>
      <div className="controls">
        <button aria-pressed={ble} onClick={() => select(true)}>
          Plaud BLE
        </button>
        <button aria-pressed={!ble} onClick={() => select(false)}>
          Export ZIP
        </button>
      </div>
      <Transfer key={String(ble)} ble={ble} />
    </div>
  );
}

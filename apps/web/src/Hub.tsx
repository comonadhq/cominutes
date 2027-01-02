import { useState } from "react";
import { Icon } from "./Icon";

export function Hub() {
  const [epoch, advance] = useState(1);
  const [revoked, revoke] = useState(false);
  const linux = epoch % 2 === 0;
  const hub = "Hub · Epoch " + epoch;
  return (
    <div className="card blockpad">
      <h3>Choose your Vault Hub.</h3>
      <p>
        Activate one verified device in Electron or run cominutes-hubd. Pair
        peers by QR with Ed25519 keys.
      </p>
      <div className="network" aria-live="polite">
        <div className={!linux ? "success" : ""}>
          <Icon name="screen" size={24} />
          MacBook<small>{linux ? "Paired" : hub}</small>
        </div>
        <div className={revoked ? "danger" : ""}>
          <Icon name="phone" size={24} />
          iPhone<small>{revoked ? "Auth rejected" : "Paired"}</small>
        </div>
        <div className={linux ? "success" : ""}>
          <Icon name="screen" size={24} />
          Linux workstation<small>{linux ? hub : "Paired"}</small>
        </div>
      </div>
      <p>
        {epoch > 1
          ? "I2.5 · The previous epoch can no longer commit."
          : "I2.5 · Handover advances the fencing epoch."}{" "}
        {revoked
          ? "I2.10 · Sync, blob transfers and leases denied."
          : "Revoke the iPhone to deny access immediately."}
      </p>
      <div className="controls">
        <button onClick={() => advance(epoch + 1)}>Handover Hub</button>
        <button disabled={revoked} onClick={() => revoke(true)}>
          Revoke Stolen Device
        </button>
      </div>
    </div>
  );
}

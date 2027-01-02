import { useState } from "react";
import { Icon } from "./Icon";
import { Status } from "./Status";

export function Hub() {
  const [epoch, advance] = useState(1);
  const [revoked, revoke] = useState(false);
  const linux = epoch % 2 === 0;
  const hub = "Hub · Epoch " + epoch;
  return (
    <div className="card blockpad">
      <Status release="planned" />
      <h3>Choose which device runs your hub.</h3>
      <p>
        One trusted device coordinates the rest. Run the hub inside the desktop
        app or on its own, and pair other devices with a QR code.{" "}
        <code className="ident">cominutes-hubd</code>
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
          ? "The previous hub can no longer save changes."
          : "Each handover locks out the previous hub."}{" "}
        {revoked
          ? "The iPhone can’t sync or fetch files any more."
          : "Revoke the iPhone to cut off its access."}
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

import { useState, type FormEvent } from "react";
import { CoMinutesLogo } from "@cominutes/ui";
import { Icon } from "./Icon";

async function register(email: string, website: string) {
  const response = await fetch("/api/waitlist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, website }),
    signal: AbortSignal.timeout(12000),
    redirect: "error",
  });
  return response.status;
}

type State = "ready" | "pending" | "accepted" | "invalid" | "unavailable";
export function Waitlist({ submit = register }: { submit?: typeof register }) {
  const [state, set] = useState<State>("ready");
  async function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state === "pending") return;
    const form = event.currentTarget;
    const input = form.querySelector("input[type=email]");
    const website = form.querySelector("input[name=website]");
    if (
      !(input instanceof HTMLInputElement) ||
      !(website instanceof HTMLInputElement)
    )
      return;
    set("pending");
    try {
      const status = await submit(input.value.trim(), website.value);
      set(
        status === 204
          ? "accepted"
          : status === 400
            ? "invalid"
            : "unavailable",
      );
    } catch {
      set("unavailable");
    }
  }
  return (
    <div className="signup">
      <button
        className="dismiss"
        aria-label="Close waitlist"
        onClick={(event) => event.currentTarget.closest("dialog")?.close()}
      >
        <Icon name="close" size={20} />
      </button>
      <CoMinutesLogo size={38} />
      <div aria-live="polite">
        {state === "accepted" ? (
          <>
            <h2 id="signup-title">You’re on the waitlist.</h2>
            <p>We’ll email you when CoMinutes for Mac is ready.</p>
            <button
              className="primary"
              onClick={(event) =>
                event.currentTarget.closest("dialog")?.close()
              }
            >
              Done
            </button>
          </>
        ) : (
          <>
            <h2 id="signup-title">Get the first Mac release.</h2>
            <p>Join the waitlist for one email when CoMinutes launches.</p>
            <form onSubmit={join}>
              <label htmlFor="launch-email">Email address</label>
              <input
                id="launch-email"
                type="email"
                autoComplete="email"
                required
                maxLength={254}
                readOnly={state === "pending"}
                placeholder="Your email address"
                aria-describedby="signup-policy signup-error"
              />
              <input name="website" hidden tabIndex={-1} autoComplete="off" />
              <div id="signup-error" className="danger">
                {state === "invalid"
                  ? "Enter a valid email address."
                  : state === "unavailable"
                    ? "We couldn’t save your email. Please try again."
                    : null}
              </div>
              <button className="primary" disabled={state === "pending"}>
                {state === "pending" ? "Joining…" : "Notify me"}
                <Icon name="arrow" />
              </button>
              <small id="signup-policy">
                We store your email with Resend for this release only. No
                meeting data is collected.
              </small>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { analyticsOptedOut, setAnalyticsOptOut } from "./analytics";

type Choice = "loading" | "counted" | "excluded" | "blocked";

export function AnalyticsChoice() {
  const [choice, set] = useState<Choice>("loading");
  useEffect(() => set(analyticsOptedOut() ? "excluded" : "counted"), []);
  const excluded = choice === "excluded";
  function toggle() {
    if (!setAnalyticsOptOut(!excluded)) set("blocked");
    else set(excluded ? "counted" : "excluded");
  }
  return (
    <div className="instrument callout accent">
      <p aria-live="polite">
        {choice === "blocked"
          ? "Your browser blocked local storage, so we couldn’t save that choice."
          : excluded
            ? "Visits from this browser aren’t counted."
            : "Visits from this browser are counted in our aggregate analytics."}
      </p>
      <div className="controls">
        <button disabled={choice === "loading"} onClick={toggle}>
          {excluded ? "Count my visits again" : "Opt out of analytics"}
        </button>
      </div>
    </div>
  );
}

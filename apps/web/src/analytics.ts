import { host } from "./links";
import { readPreference, savePreference } from "./storage";

const source = "/js/script.js";
const optOutKey = "plausible_ignore";

export function loadAnalytics(doc: Document, hostname: string) {
  if (hostname !== host || doc.querySelector(`script[src="${source}"]`)) return;
  const script = doc.createElement("script");
  script.defer = true;
  script.setAttribute("data-domain", host);
  script.setAttribute("data-api", "/api/event");
  script.setAttribute("src", source);
  doc.head.append(script);
}

export function analyticsOptedOut() {
  return readPreference(optOutKey) === "true";
}

export function setAnalyticsOptOut(optOut: boolean) {
  return savePreference(optOutKey, optOut ? "true" : null);
}

import { expect, test } from "bun:test";
import { act } from "react";
import { loadAnalytics } from "../src/analytics";
import { App } from "../src/App";
import { button, click, mount } from "./dom";

async function press(target: Element, key: string, shiftKey = false) {
  await act(() => {
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key,
        shiftKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

test("[control:web-focus] the waitlist traps focus and returns it on Escape", async () => {
  await mount(<App index={[]} models={[]} />);
  const trigger = button("Join the waitlist");
  await click("Join the waitlist");
  const dialog = document.querySelector("dialog");
  const background = document.querySelector("main");
  const email = document.getElementById("launch-email");
  const close = button("Close waitlist");
  const privacy = dialog?.querySelector('a[href="/privacy"]');
  if (!dialog || !background || !email || !(privacy instanceof HTMLElement))
    throw new Error("Missing waitlist parts");
  expect(dialog.open).toBe(true);
  expect(background.closest("[inert]")).not.toBeNull();
  expect(dialog.closest("[inert]")).toBeNull();
  expect(document.activeElement === email).toBe(true);
  privacy.focus();
  await press(privacy, "Tab");
  expect(document.activeElement === close).toBe(true);
  await press(close, "Tab", true);
  expect(document.activeElement === privacy).toBe(true);
  await press(privacy, "Escape");
  expect(dialog.open).toBe(false);
  expect(background.closest("[inert]")).toBeNull();
  expect(document.activeElement === trigger).toBe(true);
});

test("[control:web-theme] the chosen theme persists across visits", async () => {
  await mount(<App index={[]} models={[]} />);
  document.documentElement.dataset.mode = "light";
  await click("Use dark mode");
  expect(document.documentElement.dataset.mode).toBe("dark");
  expect(window.localStorage.getItem("cominutes-theme")).toBe("dark");
  await click("Use light mode");
  expect(window.localStorage.getItem("cominutes-theme")).toBe("light");
});

test("the mobile menu names its close action and the logo has one label", async () => {
  await mount(<App index={[]} models={[]} />);
  await click("Navigation");
  expect(button("Close navigation").getAttribute("aria-expanded")).toBe("true");
  const logo = document.querySelector('header a[aria-label="CoMinutes home"]');
  expect(logo?.querySelector("[aria-hidden=true] svg")).not.toBeNull();
  expect(document.querySelector("a.skip")?.getAttribute("href")).toBe(
    "#content",
  );
});

test("[control:web-analytics] Plausible loads once through the same origin on production only", async () => {
  await mount(<p>fixture</p>);
  const scripts = () =>
    [...document.querySelectorAll("script")].map((s) => [
      s.getAttribute("src"),
      s.getAttribute("data-domain"),
      s.getAttribute("data-api"),
      s.defer,
    ]);
  loadAnalytics(document, "cominutes.vercel.app");
  loadAnalytics(document, "localhost");
  expect(scripts()).toEqual([]);
  loadAnalytics(document, "cominutes.com");
  loadAnalytics(document, "cominutes.com");
  expect(scripts()).toEqual([
    ["/js/script.js", "cominutes.com", "/api/event", true],
  ]);
});

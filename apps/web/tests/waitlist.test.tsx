import { expect, test } from "bun:test";
import * as endpoint from "../src/app/api/waitlist/route";
import { subscribe } from "../src/subscribe";
import { act } from "react";
import { mount, page } from "./dom";
import { Waitlist } from "../src/Waitlist";

const domain = "example.com";
const reader = "reader@" + domain;
const site = "https://example.com";
const config = { key: "fixture", topic: "release" };
test("the route rejects every method but POST before contacting Resend", async () => {
  for (const method of [
    "GET",
    "HEAD",
    "PUT",
    "PATCH",
    "DELETE",
    "OPTIONS",
  ] as const) {
    const response = await endpoint[method](new Request(site, { method }));
    expect([method, response.status]).toEqual([method, 405]);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect((await endpoint.POST(post({ email: "reader@" }))).status).toBe(400);
});
function post(data: unknown, origin = site) {
  return new Request(site + "/api/waitlist", {
    method: "POST",
    headers: { "Content-Type": "application/json", origin },
    body: JSON.stringify(data),
  });
}
test("the origin check uses the requested host when Next.js rewrites the URL", async () => {
  const internal = "http://localhost:3000";
  for (const [host, origin, status] of [
    ["127.0.0.1:3000", "http://127.0.0.1:3000", 400],
    ["127.0.0.1:3000", internal, 403],
    ["127.0.0.1:3000", "https://127.0.0.1:3000", 403],
    ["bad host", internal, 403],
  ] as const) {
    const request = new Request(internal + "/api/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json", host, origin },
      body: "{}",
    });
    expect([host, origin, (await endpoint.POST(request)).status]).toEqual([
      host,
      origin,
      status,
    ]);
  }
});
test("[control:web-topic] new signups join only the release topic, even with unrelated default opt-ins", async () => {
  const calls: Request[] = [];
  const response = await subscribe(
    post({ email: `  Reader+Mac@${domain.toUpperCase()}  `, note: "private" }),
    config,
    async (r) => {
      calls.push(r);
      if (r.method === "PATCH") return new Response(null, { status: 404 });
      if (r.method === "GET")
        return Response.json({
          has_more: false,
          data: [
            { id: "release", default_subscription: "opt_out" },
            { id: "other", default_subscription: "opt_in" },
          ],
        });
      return Response.json({ id: "contact" });
    },
  );
  expect(response.status).toBe(204);
  expect(calls.length).toBe(3);
  const call = calls.at(-1);
  expect(call?.url).toBe("https://api.resend.com/contacts");
  expect(call?.headers.get("authorization")).toBe("Bearer fixture");
  expect(await call?.json()).toEqual({
    email: "reader+mac@" + domain,
    topics: [
      { id: "release", subscription: "opt_in" },
      { id: "other", subscription: "opt_out" },
    ],
  });
});

test("bad input, cross-site requests, bots and missing configuration never reach Resend", async () => {
  let calls = 0;
  const transport = async () => {
    calls++;
    return Response.json({ id: "contact" });
  };
  const data = { email: reader };
  for (const [request, status] of [
    [new Request(site), 405],
    [post(data, "https://other.example"), 403],
    [post({ email: "reader@" }), 400],
    [post({ email: reader.replace(".", "..") }), 400],
    [post({ email: [] }), 400],
    [post({ ...data, website: "bot" }), 204],
    [post({ email: "a".repeat(3000) }), 413],
    [new Request(site, { method: "POST", body: "not json" }), 415],
    [
      new Request(site, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      }),
      400,
    ],
  ] as const)
    expect((await subscribe(request, config, transport)).status).toBe(status);
  expect(
    (await subscribe(post(data), { ...config, key: undefined }, transport))
      .status,
  ).toBe(503);
  expect(calls).toBe(0);
});
test("[control:web-failures] Resend errors never expose account details or report a signup", async () => {
  for (const send of [
    async () => Response.json({ error: "internal" }, { status: 403 }),
    async () => Response.json({}),
    async () => {
      throw new Error("timeout");
    },
  ]) {
    const res = await subscribe(post({ email: reader }), config, send);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("");
  }
});

test("[control:web-repeat] repeat signups only update one topic and never reset global unsubscribes", async () => {
  const calls: Request[] = [];
  const res = await subscribe(
    post({ email: "Reader+Mac@" + domain }),
    config,
    async (r) => {
      calls.push(r);
      return Response.json({ id: "release" });
    },
  );
  expect(res.status).toBe(204);
  expect(calls.length).toBe(1);
  const [call] = calls;
  expect(call?.method).toBe("PATCH");
  expect(call?.url).toBe(
    "https://api.resend.com/contacts/reader%2Bmac%40example.com/topics",
  );
  expect(await call?.json()).toEqual([
    { id: "release", subscription: "opt_in" },
  ]);
});

test("[control:web-signup] signup preserves the address for retry and clears it after real acceptance", async () => {
  const attempts: string[] = [];
  await mount(
    <Waitlist
      submit={async (email) => {
        attempts.push(email);
        return attempts.length === 1 ? 503 : 204;
      }}
    />,
  );
  const input = document.querySelector("input[type=email]");
  if (!(input instanceof HTMLInputElement))
    throw new Error("Missing signup field");
  input.value = reader;
  const form = input.form;
  if (!form) throw new Error("Missing signup form");
  async function submit() {
    await act(async () => {
      form?.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  }
  await submit();
  expect(page()).toContain("Please try again");
  expect(input.value).toBe(reader);
  await submit();
  expect(attempts).toEqual([reader, reader]);
  expect(page()).toContain("You’re on the waitlist");
  expect(document.querySelector("input[type=email]")).toBeNull();
});

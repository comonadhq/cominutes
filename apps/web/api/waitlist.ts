type Settings = { key: string | undefined; topic: string | undefined };
type Send = (request: Request) => Promise<Response>;
function reply(status: number) {
  return new Response(null, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function hasId(value: unknown): value is { id: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    value.id.length > 0
  );
}

function otherTopics(raw: unknown, release: string) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("data" in raw) ||
    !Array.isArray(raw.data) ||
    !("has_more" in raw) ||
    raw.has_more !== false
  )
    return;
  const topics: { id: string; subscription: "opt_out" }[] = [];
  let found = false;
  for (const item of raw.data) {
    if (!hasId(item)) return;
    if (item.id === release) found = true;
    else topics.push({ id: item.id, subscription: "opt_out" });
  }
  return found ? topics : undefined;
}

const address =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
export async function subscribe(
  request: Request,
  { key, topic }: Settings,
  send: Send,
) {
  if (request.method !== "POST") return reply(405);
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return reply(403);
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/json"
  )
    return reply(415);
  if (Number(request.headers.get("content-length")) > 1024) return reply(413);
  let input: unknown;
  try {
    const body = await request.text();
    if (body.length > 1024) return reply(413);
    input = JSON.parse(body);
  } catch {
    return reply(400);
  }
  if (
    !input ||
    typeof input !== "object" ||
    !("email" in input) ||
    typeof input.email !== "string"
  )
    return reply(400);
  if ("website" in input && input.website !== "") return reply(204);
  const email = input.email.trim().toLowerCase();
  if (
    email.length > 254 ||
    email.startsWith(".") ||
    email.includes("..") ||
    email.includes(".@") ||
    email.indexOf("@") > 64 ||
    !address.test(email)
  )
    return reply(400);
  if (!key || !topic) return reply(503);

  const signal = AbortSignal.timeout(8000);
  function resend(path: string, method: string, body?: unknown) {
    return send(
      new Request("https://api.resend.com/" + path, {
        method,
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
        redirect: "error",
      }),
    );
  }
  const release = { id: topic, subscription: "opt_in" };
  try {
    const changed = await resend(
      "contacts/" + encodeURIComponent(email) + "/topics",
      "PATCH",
      [release],
    );
    if (changed.status !== 404) {
      return reply(changed.ok && hasId(await changed.json()) ? 204 : 503);
    }
    const list = await resend("topics?limit=100", "GET");
    if (!list.ok) return reply(503);
    const excluded = otherTopics(await list.json(), topic);
    if (!excluded) return reply(503);
    const created = await resend("contacts", "POST", {
      email,
      topics: [release, ...excluded],
    });
    return reply(created.ok && hasId(await created.json()) ? 204 : 503);
  } catch {
    return reply(503);
  }
}

export default {
  fetch(request: Request) {
    return subscribe(
      request,
      {
        key: process.env.RESEND_API_KEY,
        topic: process.env.RESEND_WAITLIST_TOPIC_ID,
      },
      (r) => fetch(r),
    );
  },
};

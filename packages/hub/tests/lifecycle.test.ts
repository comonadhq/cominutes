import { describe, expect, test } from "bun:test";
import { parseDeviceId, type DeviceId } from "@cominutes/core";
import {
  HUB_ROUTES,
  parseHubRoute,
  type HubRoute,
} from "../src/transport/index";
import {
  createInitialHubState,
  nextHubEpoch,
  parseHubEpoch,
  parseListenerHandleId,
  remainingListenersToClose,
  transitionHubState,
  type HubLifecycleEvent,
  type HubLifecycleState,
  type HubStartFailure,
  type ListenerHandleId,
} from "../src/lifecycle/index";

function mustDeviceId(hex32: string): DeviceId {
  const res = parseDeviceId(`dev_${hex32}`);
  if (!res.ok) throw new Error(`Invalid test deviceId: ${hex32}`);
  return res.value;
}

function mustListenerId(raw: string): ListenerHandleId {
  const res = parseListenerHandleId(raw);
  if (!res.ok) throw new Error(`Invalid listener id: ${raw}`);
  return res.value;
}

const HUB_DEV = mustDeviceId("11".repeat(16));
const LISTENER_A = mustListenerId("listener-loopback");
const LISTENER_B = mustListenerId("listener-lan");

const BIND_FAILURE: HubStartFailure = {
  kind: "listener-bind-failed",
  listenerId: LISTENER_B,
  message: "EADDRINUSE",
};

describe("Hub routes and lifecycle state machine [I2.2, I2.5, A4]", () => {
  test("HUB_ROUTES defines exact ordered route ladder and parseHubRoute validates all routes", () => {
    expect(HUB_ROUTES).toEqual([
      "loopback",
      "lan_mdns",
      "tailscale",
      "cloudflare_tunnel",
      "lan_p2p",
    ]);
    for (const route of HUB_ROUTES) {
      const parsed = parseHubRoute(route);
      expect(parsed).toEqual({ ok: true, value: route satisfies HubRoute });
    }
    expect(parseHubRoute("unknown_route")).toEqual({
      ok: false,
      error: { kind: "invalid-route", value: "unknown_route" },
    });
    expect(parseHubRoute(42)).toEqual({
      ok: false,
      error: { kind: "invalid-route", value: 42 },
    });
  });

  test("HubEpoch parser enforces positive safe integers and monotonic increments [I2.5]", () => {
    const e1 = parseHubEpoch(1);
    expect(e1.ok).toBe(true);
    if (!e1.ok) return;
    const e2 = nextHubEpoch(e1.value);
    expect(e2.ok).toBe(true);
    if (!e2.ok) return;
    expect(Number(e2.value)).toBe(2);

    expect(parseHubEpoch(0).ok).toBe(false);
    expect(parseHubEpoch(-1).ok).toBe(false);
    expect(parseHubEpoch(1.5).ok).toBe(false);
    expect(parseHubEpoch("1").ok).toBe(false);
    expect(nextHubEpoch(undefined)).toEqual(e1);
  });

  test("validates every lifecycle transition in a complete state-event matrix [I2.2, I2.5]", () => {
    const epoch1Res = parseHubEpoch(1);
    const epoch2Res = parseHubEpoch(2);
    if (!epoch1Res.ok || !epoch2Res.ok) throw new Error("invalid epochs");
    const epoch1 = epoch1Res.value;
    const epoch2 = epoch2Res.value;

    const clientOnly = createInitialHubState();
    expect(clientOnly.status).toBe("ClientOnly");

    const startingRes = transitionHubState(clientOnly, {
      kind: "begin-start",
      hubDeviceId: HUB_DEV,
      epoch: epoch1,
      startedAtMs: 1_000,
    });
    expect(startingRes.ok).toBe(true);
    if (!startingRes.ok) return;
    const starting = startingRes.value;
    expect(starting.status).toBe("HubStarting");

    const withListenerRes = transitionHubState(starting, {
      kind: "listener-opened",
      listenerId: LISTENER_A,
    });
    expect(withListenerRes.ok).toBe(true);
    if (!withListenerRes.ok) return;
    const startingWithListener = withListenerRes.value;

    const activeRes = transitionHubState(startingWithListener, {
      kind: "activation-succeeded",
      activatedAtMs: 1_100,
    });
    expect(activeRes.ok).toBe(true);
    if (!activeRes.ok) return;
    const active = activeRes.value;
    expect(active.status).toBe("HubActive");

    const activeWithReqRes = transitionHubState(active, {
      kind: "request-started",
    });
    expect(activeWithReqRes.ok).toBe(true);
    if (!activeWithReqRes.ok) return;
    const activeWithReq = activeWithReqRes.value;

    const drainingRes = transitionHubState(activeWithReq, {
      kind: "begin-drain",
      drainStartedAtMs: 2_000,
      drainTimeoutMs: 5_000,
      reason: "shutdown",
    });
    expect(drainingRes.ok).toBe(true);
    if (!drainingRes.ok) return;
    const drainingWithReq = drainingRes.value;
    expect(drainingWithReq.status).toBe("HubDraining");

    const drainingIdleRes = transitionHubState(drainingWithReq, {
      kind: "request-finished",
    });
    expect(drainingIdleRes.ok).toBe(true);
    if (!drainingIdleRes.ok) return;
    const drainingIdle = drainingIdleRes.value;

    const states: readonly {
      readonly name: string;
      readonly state: HubLifecycleState;
    }[] = [
      { name: "ClientOnly", state: clientOnly },
      { name: "HubStarting(0 listeners)", state: starting },
      { name: "HubStarting(1 listener)", state: startingWithListener },
      { name: "HubActive(idle)", state: active },
      { name: "HubDraining(in-flight)", state: drainingWithReq },
      { name: "HubDraining(idle)", state: drainingIdle },
    ];

    const events: readonly {
      readonly name: string;
      readonly event: HubLifecycleEvent;
      readonly allowedIn: readonly string[];
    }[] = [
      {
        name: "begin-start",
        event: {
          kind: "begin-start",
          hubDeviceId: HUB_DEV,
          epoch: epoch2,
          startedAtMs: 3_000,
        },
        allowedIn: ["ClientOnly"],
      },
      {
        name: "listener-opened(B)",
        event: { kind: "listener-opened", listenerId: LISTENER_B },
        allowedIn: ["HubStarting(0 listeners)", "HubStarting(1 listener)"],
      },
      {
        name: "activation-succeeded",
        event: { kind: "activation-succeeded", activatedAtMs: 1_200 },
        allowedIn: ["HubStarting(1 listener)"],
      },
      {
        name: "activation-failed(A closed)",
        event: {
          kind: "activation-failed",
          failure: BIND_FAILURE,
          closedListeners: [LISTENER_A],
        },
        allowedIn: ["HubStarting(0 listeners)", "HubStarting(1 listener)"],
      },
      {
        name: "request-started",
        event: { kind: "request-started" },
        allowedIn: ["HubActive(idle)"],
      },
      {
        name: "request-finished",
        event: { kind: "request-finished" },
        allowedIn: ["HubDraining(in-flight)"],
      },
      {
        name: "begin-drain",
        event: {
          kind: "begin-drain",
          drainStartedAtMs: 2_500,
          drainTimeoutMs: 1_000,
          reason: "stop",
        },
        allowedIn: ["HubActive(idle)"],
      },
      {
        name: "finish-drain(no timeout)",
        event: {
          kind: "finish-drain",
          finishedAtMs: 2_600,
          closedListeners: [LISTENER_A],
          timedOut: false,
        },
        allowedIn: ["HubDraining(idle)"],
      },
    ];

    for (const s of states) {
      for (const e of events) {
        const result = transitionHubState(s.state, e.event);
        const expectedOk = e.allowedIn.includes(s.name);
        expect(result.ok).toBe(expectedOk);
      }
    }
  });

  test("failed activation rollback refuses leaked partial listeners and consumes epoch monotonically [I2.2, I2.5]", () => {
    const epoch1Res = parseHubEpoch(1);
    const epoch2Res = parseHubEpoch(2);
    if (!epoch1Res.ok || !epoch2Res.ok) throw new Error("invalid epochs");

    const s1 = transitionHubState(createInitialHubState(), {
      kind: "begin-start",
      hubDeviceId: HUB_DEV,
      epoch: epoch1Res.value,
      startedAtMs: 1_000,
    });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;

    const s2 = transitionHubState(s1.value, {
      kind: "listener-opened",
      listenerId: LISTENER_A,
    });
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    expect(remainingListenersToClose(s2.value, [])).toEqual([LISTENER_A]);

    const leaked = transitionHubState(s2.value, {
      kind: "activation-failed",
      failure: BIND_FAILURE,
      closedListeners: [],
    });
    expect(leaked).toEqual({
      ok: false,
      error: {
        kind: "partial-listeners-open",
        openListeners: [LISTENER_A],
      },
    });

    const rolledBack = transitionHubState(s2.value, {
      kind: "activation-failed",
      failure: BIND_FAILURE,
      closedListeners: [LISTENER_A],
    });
    expect(rolledBack.ok).toBe(true);
    if (!rolledBack.ok) return;
    expect(rolledBack.value).toEqual({
      status: "ClientOnly",
      lastEpoch: epoch1Res.value,
      lastHubDeviceId: HUB_DEV,
      lastFailure: BIND_FAILURE,
    });

    const reusedEpoch = transitionHubState(rolledBack.value, {
      kind: "begin-start",
      hubDeviceId: HUB_DEV,
      epoch: epoch1Res.value,
      startedAtMs: 2_000,
    });
    expect(reusedEpoch).toEqual({
      ok: false,
      error: {
        kind: "non-monotonic-epoch",
        lastEpoch: epoch1Res.value,
        presentedEpoch: epoch1Res.value,
      },
    });

    const freshEpoch = transitionHubState(rolledBack.value, {
      kind: "begin-start",
      hubDeviceId: HUB_DEV,
      epoch: epoch2Res.value,
      startedAtMs: 2_000,
    });
    expect(freshEpoch.ok).toBe(true);
  });

  test("HubDraining rejects new requests and allows finish-drain after timeout deadline [I2.2]", () => {
    const epoch1Res = parseHubEpoch(1);
    if (!epoch1Res.ok) throw new Error("invalid epoch");

    const s1 = transitionHubState(createInitialHubState(), {
      kind: "begin-start",
      hubDeviceId: HUB_DEV,
      epoch: epoch1Res.value,
      startedAtMs: 100,
    });
    if (!s1.ok) throw new Error("begin-start failed");
    const s2 = transitionHubState(s1.value, {
      kind: "listener-opened",
      listenerId: LISTENER_A,
    });
    if (!s2.ok) throw new Error("listener-opened failed");
    const s3 = transitionHubState(s2.value, {
      kind: "activation-succeeded",
      activatedAtMs: 200,
    });
    if (!s3.ok) throw new Error("activation-succeeded failed");
    const s4 = transitionHubState(s3.value, { kind: "request-started" });
    if (!s4.ok) throw new Error("request-started failed");
    const s5 = transitionHubState(s4.value, {
      kind: "begin-drain",
      drainStartedAtMs: 300,
      drainTimeoutMs: 1_000,
      reason: "sigterm",
    });
    if (!s5.ok) throw new Error("begin-drain failed");

    const rejectedNewReq = transitionHubState(s5.value, {
      kind: "request-started",
    });
    expect(rejectedNewReq.ok).toBe(false);

    const earlyFinish = transitionHubState(s5.value, {
      kind: "finish-drain",
      finishedAtMs: 1_299,
      closedListeners: [LISTENER_A],
      timedOut: true,
    });
    expect(earlyFinish.ok).toBe(false);

    const timedOutFinish = transitionHubState(s5.value, {
      kind: "finish-drain",
      finishedAtMs: 1_300,
      closedListeners: [LISTENER_A],
      timedOut: true,
    });
    expect(timedOutFinish.ok).toBe(true);
    if (!timedOutFinish.ok) return;
    expect(timedOutFinish.value.status).toBe("ClientOnly");
    if (timedOutFinish.value.status !== "ClientOnly") return;
    expect(timedOutFinish.value.lastEpoch).toBe(epoch1Res.value);
  });
});

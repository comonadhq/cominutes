import { err, ok, type DeviceId, type Result } from "@cominutes/core";

export type HubRole =
  "ClientOnly" | "HubStarting" | "HubActive" | "HubDraining";

declare const HubEpochBrand: unique symbol;
export type HubEpoch = number & { readonly [HubEpochBrand]: "HubEpoch" };

declare const ListenerHandleIdBrand: unique symbol;
export type ListenerHandleId = string & {
  readonly [ListenerHandleIdBrand]: "ListenerHandleId";
};

const LISTENER_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function isHubEpoch(value: number): value is HubEpoch {
  return Number.isSafeInteger(value) && value >= 1;
}

function isListenerHandleId(value: string): value is ListenerHandleId {
  return LISTENER_ID_RE.test(value);
}

export type HubEpochError =
  | { readonly kind: "invalid-epoch"; readonly value: unknown }
  | { readonly kind: "epoch-overflow"; readonly epoch: HubEpoch };

export type ListenerHandleIdError = {
  readonly kind: "invalid-listener-id";
  readonly value: unknown;
};

export function parseHubEpoch(input: unknown): Result<HubEpoch, HubEpochError> {
  if (typeof input !== "number" || !isHubEpoch(input)) {
    return err({ kind: "invalid-epoch", value: input });
  }
  return ok(input);
}

export function nextHubEpoch(
  current: HubEpoch | undefined,
): Result<HubEpoch, HubEpochError> {
  if (current === undefined) {
    return parseHubEpoch(1);
  }
  if (current >= Number.MAX_SAFE_INTEGER) {
    return err({ kind: "epoch-overflow", epoch: current });
  }
  return parseHubEpoch(current + 1);
}

export function parseListenerHandleId(
  input: unknown,
): Result<ListenerHandleId, ListenerHandleIdError> {
  if (typeof input !== "string" || !isListenerHandleId(input)) {
    return err({ kind: "invalid-listener-id", value: input });
  }
  return ok(input);
}

export type HubStartFailure =
  | {
      readonly kind: "listener-bind-failed";
      readonly listenerId: ListenerHandleId;
      readonly message: string;
    }
  | {
      readonly kind: "storage-init-failed";
      readonly message: string;
    }
  | {
      readonly kind: "vault-verification-failed";
      readonly message: string;
    }
  | {
      readonly kind: "hub-already-active";
      readonly activeHubDeviceId: DeviceId;
      readonly activeState: Exclude<HubRole, "ClientOnly">;
      readonly activeEpoch: HubEpoch | undefined;
    }
  | {
      readonly kind: "no-listeners-configured";
    };

export type ClientOnlyState = {
  readonly status: "ClientOnly";
  readonly lastEpoch: HubEpoch | undefined;
  readonly lastHubDeviceId: DeviceId | undefined;
  readonly lastFailure: HubStartFailure | undefined;
};

export type HubStartingState = {
  readonly status: "HubStarting";
  readonly hubDeviceId: DeviceId;
  readonly epoch: HubEpoch;
  readonly startedAtMs: number;
  readonly openedListeners: readonly ListenerHandleId[];
};

export type HubActiveState = {
  readonly status: "HubActive";
  readonly hubDeviceId: DeviceId;
  readonly epoch: HubEpoch;
  readonly activatedAtMs: number;
  readonly listeners: readonly ListenerHandleId[];
  readonly inFlightRequests: number;
};

export type HubDrainingState = {
  readonly status: "HubDraining";
  readonly hubDeviceId: DeviceId;
  readonly epoch: HubEpoch;
  readonly drainStartedAtMs: number;
  readonly drainDeadlineMs: number;
  readonly listeners: readonly ListenerHandleId[];
  readonly inFlightRequests: number;
  readonly reason: string;
};

export type HubLifecycleState =
  ClientOnlyState | HubStartingState | HubActiveState | HubDrainingState;

export type HubLifecycleEvent =
  | {
      readonly kind: "begin-start";
      readonly hubDeviceId: DeviceId;
      readonly epoch: HubEpoch;
      readonly startedAtMs: number;
    }
  | {
      readonly kind: "listener-opened";
      readonly listenerId: ListenerHandleId;
    }
  | {
      readonly kind: "listener-closed";
      readonly listenerId: ListenerHandleId;
    }
  | {
      readonly kind: "activation-succeeded";
      readonly activatedAtMs: number;
    }
  | {
      readonly kind: "activation-failed";
      readonly failure: HubStartFailure;
      readonly closedListeners: readonly ListenerHandleId[];
    }
  | { readonly kind: "request-started" }
  | { readonly kind: "request-finished" }
  | {
      readonly kind: "begin-drain";
      readonly drainStartedAtMs: number;
      readonly drainTimeoutMs: number;
      readonly reason: string;
    }
  | {
      readonly kind: "finish-drain";
      readonly finishedAtMs: number;
      readonly closedListeners: readonly ListenerHandleId[];
      readonly timedOut: boolean;
    };

export type HubTransitionError =
  | {
      readonly kind: "invalid-transition";
      readonly from: HubRole;
      readonly event: HubLifecycleEvent["kind"];
    }
  | {
      readonly kind: "non-monotonic-epoch";
      readonly lastEpoch: HubEpoch;
      readonly presentedEpoch: HubEpoch;
    }
  | {
      readonly kind: "duplicate-listener";
      readonly listenerId: ListenerHandleId;
    }
  | { readonly kind: "no-listeners-opened" }
  | {
      readonly kind: "partial-listeners-open";
      readonly openListeners: readonly ListenerHandleId[];
    }
  | {
      readonly kind: "requests-still-in-flight";
      readonly inFlightRequests: number;
    }
  | { readonly kind: "drain-deadline-not-reached"; readonly deadlineMs: number }
  | { readonly kind: "no-in-flight-requests" }
  | { readonly kind: "invalid-timestamp"; readonly value: number };

function isNonNegativeSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function createInitialHubState(
  lastEpoch?: HubEpoch,
  lastHubDeviceId?: DeviceId,
): ClientOnlyState {
  return Object.freeze({
    status: "ClientOnly",
    lastEpoch,
    lastHubDeviceId,
    lastFailure: undefined,
  });
}

export function remainingListenersToClose(
  state: HubLifecycleState,
  closedListeners: readonly ListenerHandleId[],
): readonly ListenerHandleId[] {
  const closed = new Set<ListenerHandleId>(closedListeners);
  switch (state.status) {
    case "ClientOnly":
      return [];
    case "HubStarting":
      return state.openedListeners.filter((id) => !closed.has(id));
    case "HubActive":
    case "HubDraining":
      return state.listeners.filter((id) => !closed.has(id));
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export function transitionHubState(
  state: HubLifecycleState,
  event: HubLifecycleEvent,
): Result<HubLifecycleState, HubTransitionError> {
  switch (state.status) {
    case "ClientOnly": {
      if (event.kind !== "begin-start") {
        return err({
          kind: "invalid-transition",
          from: state.status,
          event: event.kind,
        });
      }
      if (!isNonNegativeSafeInt(event.startedAtMs)) {
        return err({ kind: "invalid-timestamp", value: event.startedAtMs });
      }
      if (state.lastEpoch !== undefined && event.epoch <= state.lastEpoch) {
        return err({
          kind: "non-monotonic-epoch",
          lastEpoch: state.lastEpoch,
          presentedEpoch: event.epoch,
        });
      }
      return ok(
        Object.freeze({
          status: "HubStarting",
          hubDeviceId: event.hubDeviceId,
          epoch: event.epoch,
          startedAtMs: event.startedAtMs,
          openedListeners: Object.freeze([]),
        }),
      );
    }

    case "HubStarting": {
      switch (event.kind) {
        case "listener-opened": {
          if (state.openedListeners.includes(event.listenerId)) {
            return err({
              kind: "duplicate-listener",
              listenerId: event.listenerId,
            });
          }
          return ok(
            Object.freeze({
              ...state,
              openedListeners: Object.freeze([
                ...state.openedListeners,
                event.listenerId,
              ]),
            }),
          );
        }
        case "listener-closed": {
          if (!state.openedListeners.includes(event.listenerId)) {
            return err({
              kind: "invalid-transition",
              from: state.status,
              event: event.kind,
            });
          }
          return ok(
            Object.freeze({
              ...state,
              openedListeners: Object.freeze(
                state.openedListeners.filter((id) => id !== event.listenerId),
              ),
            }),
          );
        }
        case "activation-succeeded": {
          if (!isNonNegativeSafeInt(event.activatedAtMs)) {
            return err({
              kind: "invalid-timestamp",
              value: event.activatedAtMs,
            });
          }
          if (state.openedListeners.length === 0) {
            return err({ kind: "no-listeners-opened" });
          }
          return ok(
            Object.freeze({
              status: "HubActive",
              hubDeviceId: state.hubDeviceId,
              epoch: state.epoch,
              activatedAtMs: event.activatedAtMs,
              listeners: state.openedListeners,
              inFlightRequests: 0,
            }),
          );
        }
        case "activation-failed": {
          const remaining = remainingListenersToClose(
            state,
            event.closedListeners,
          );
          if (remaining.length > 0) {
            return err({
              kind: "partial-listeners-open",
              openListeners: remaining,
            });
          }
          return ok(
            Object.freeze({
              status: "ClientOnly",
              lastEpoch: state.epoch,
              lastHubDeviceId: state.hubDeviceId,
              lastFailure: event.failure,
            }),
          );
        }
        case "begin-start":
        case "request-started":
        case "request-finished":
        case "begin-drain":
        case "finish-drain":
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: event.kind,
          });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    }

    case "HubActive": {
      switch (event.kind) {
        case "request-started":
          return ok(
            Object.freeze({
              ...state,
              inFlightRequests: state.inFlightRequests + 1,
            }),
          );
        case "request-finished": {
          if (state.inFlightRequests <= 0) {
            return err({ kind: "no-in-flight-requests" });
          }
          return ok(
            Object.freeze({
              ...state,
              inFlightRequests: state.inFlightRequests - 1,
            }),
          );
        }
        case "begin-drain": {
          if (
            !isNonNegativeSafeInt(event.drainStartedAtMs) ||
            !isNonNegativeSafeInt(event.drainTimeoutMs) ||
            !Number.isSafeInteger(event.drainStartedAtMs + event.drainTimeoutMs)
          ) {
            return err({
              kind: "invalid-timestamp",
              value: event.drainStartedAtMs,
            });
          }
          const trimmedReason = event.reason.trim();
          return ok(
            Object.freeze({
              status: "HubDraining",
              hubDeviceId: state.hubDeviceId,
              epoch: state.epoch,
              drainStartedAtMs: event.drainStartedAtMs,
              drainDeadlineMs: event.drainStartedAtMs + event.drainTimeoutMs,
              listeners: state.listeners,
              inFlightRequests: state.inFlightRequests,
              reason: trimmedReason.length > 0 ? trimmedReason : "drain",
            }),
          );
        }
        case "begin-start":
        case "listener-opened":
        case "listener-closed":
        case "activation-succeeded":
        case "activation-failed":
        case "finish-drain":
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: event.kind,
          });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    }

    case "HubDraining": {
      switch (event.kind) {
        case "listener-closed": {
          if (!state.listeners.includes(event.listenerId)) {
            return err({
              kind: "invalid-transition",
              from: state.status,
              event: event.kind,
            });
          }
          return ok(
            Object.freeze({
              ...state,
              listeners: Object.freeze(
                state.listeners.filter((id) => id !== event.listenerId),
              ),
            }),
          );
        }
        case "request-finished": {
          if (state.inFlightRequests <= 0) {
            return err({ kind: "no-in-flight-requests" });
          }
          return ok(
            Object.freeze({
              ...state,
              inFlightRequests: state.inFlightRequests - 1,
            }),
          );
        }
        case "finish-drain": {
          if (!isNonNegativeSafeInt(event.finishedAtMs)) {
            return err({
              kind: "invalid-timestamp",
              value: event.finishedAtMs,
            });
          }
          const remaining = remainingListenersToClose(
            state,
            event.closedListeners,
          );
          if (remaining.length > 0) {
            return err({
              kind: "partial-listeners-open",
              openListeners: remaining,
            });
          }
          if (state.inFlightRequests > 0) {
            if (!event.timedOut) {
              return err({
                kind: "requests-still-in-flight",
                inFlightRequests: state.inFlightRequests,
              });
            }
            if (event.finishedAtMs < state.drainDeadlineMs) {
              return err({
                kind: "drain-deadline-not-reached",
                deadlineMs: state.drainDeadlineMs,
              });
            }
          }
          return ok(
            Object.freeze({
              status: "ClientOnly",
              lastEpoch: state.epoch,
              lastHubDeviceId: state.hubDeviceId,
              lastFailure: undefined,
            }),
          );
        }
        case "begin-start":
        case "listener-opened":
        case "activation-succeeded":
        case "activation-failed":
        case "request-started":
        case "begin-drain":
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: event.kind,
          });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    }

    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

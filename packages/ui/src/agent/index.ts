import {
  createContext,
  createElement,
  useContext,
  useRef,
  type ReactNode,
} from "react";
import {
  agentTools,
  createAgent,
  registerTools,
  type AgentAction,
  type AgentChange,
  type AgentComponent,
  type AgentStep,
  type ObservedChange,
} from "@ui-sdk/react/agent";

export {
  agentTools,
  type AgentAction,
  type AgentChange,
  type AgentComponent,
  type AgentStep,
  type ObservedChange,
};

export const AGENT_CONFIRM_ATTR = "data-agent-confirm" as const;
export const AGENT_HIDDEN_ATTR = "data-agent-hidden" as const;
export const AGENT_SECRET_ATTR = "data-agent-secret" as const;
export const AGENT_RISK_ATTR = "data-agent-risk" as const;
export const AGENT_COMMAND_ID_ATTR = "data-agent-command-id" as const;

export type CommandRisk = "safe" | "policy-lowering" | "destructive";
export type AgentActionRisk = CommandRisk | "confirm-privacy";

export function agentConfirmProps(reason: string): {
  readonly "data-agent-confirm": string;
} {
  return { [AGENT_CONFIRM_ATTR]: reason };
}

export function agentRiskProps(
  risk: AgentActionRisk,
  confirmMessage?: string,
): {
  readonly "data-agent-risk": AgentActionRisk;
  readonly "data-agent-confirm"?: string;
} {
  switch (risk) {
    case "safe":
      return confirmMessage !== undefined && confirmMessage.trim().length > 0
        ? {
            [AGENT_RISK_ATTR]: "safe",
            [AGENT_CONFIRM_ATTR]: confirmMessage,
          }
        : { [AGENT_RISK_ATTR]: "safe" };
    case "policy-lowering":
    case "confirm-privacy":
      return {
        [AGENT_RISK_ATTR]: risk,
        [AGENT_CONFIRM_ATTR]:
          confirmMessage !== undefined && confirmMessage.trim().length > 0
            ? confirmMessage
            : "Policy-lowering action requires explicit Vault owner confirmation",
      };
    case "destructive":
      return {
        [AGENT_RISK_ATTR]: "destructive",
        [AGENT_CONFIRM_ATTR]:
          confirmMessage !== undefined && confirmMessage.trim().length > 0
            ? confirmMessage
            : "Destructive action requires explicit Vault owner confirmation",
      };
    default: {
      const exhaustive: never = risk;
      return exhaustive;
    }
  }
}

export function agentHiddenProps(): {
  readonly "data-agent-hidden": "true";
} {
  return { [AGENT_HIDDEN_ATTR]: "true" };
}

export function agentSecretProps(): {
  readonly "data-agent-secret": "true";
} {
  return { [AGENT_SECRET_ATTR]: "true" };
}

export type ConfirmDecisionKind =
  | "explicit-confirm-attr"
  | "policy-lowering"
  | "destructive-action"
  | "unclassified-action";

export type AgentGuardRequest = {
  readonly step: AgentAction;
  readonly kind: ConfirmDecisionKind;
  readonly reason: string;
};

export type AgentBlockedEvent = {
  readonly ref: string;
  readonly component: string;
  readonly label: string | undefined;
  readonly action: string;
  readonly args: readonly unknown[];
  readonly kind: ConfirmDecisionKind;
  readonly reason: string;
};

export type AgentBridgeOptions = {
  readonly onConfirm?: (
    request: AgentGuardRequest,
    context: { readonly signal: AbortSignal },
  ) => boolean | Promise<boolean>;
  readonly allow?: (
    step: AgentAction,
    context: { readonly signal: AbortSignal },
  ) => boolean | Promise<boolean>;
  readonly timeoutMs?: number;
};

const POLICY_LOWERING_VALUES = new Set<string>([
  "CloudAllowed",
  "HubMcpOnly",
  "CloudMirrorEncrypted",
  "CloudMirrorPlaintext",
]);

type QueryableElement = {
  readonly getAttribute: (name: string) => string | null;
  readonly hasAttribute: (name: string) => boolean;
  readonly textContent: string | null;
  readonly tagName?: string;
};

type QueryableDocument = {
  readonly querySelectorAll: (selector: string) => Iterable<QueryableElement>;
};

function isQueryableDocument(value: unknown): value is QueryableDocument {
  return (
    typeof value === "object" &&
    value !== null &&
    "querySelectorAll" in value &&
    typeof value.querySelectorAll === "function"
  );
}

function normalizeLabel(value: string | null | undefined): string {
  return (value ?? "").replaceAll(/\s+/g, " ").trim().toLowerCase();
}

function elementAccessibleLabel(el: QueryableElement): string {
  const aria = el.getAttribute("aria-label");
  if (aria !== null && aria.trim().length > 0) {
    return normalizeLabel(aria);
  }
  return normalizeLabel(el.textContent);
}

function elementMatchesComponent(
  el: QueryableElement,
  component: string,
): boolean {
  const slot = el.getAttribute("data-slot") ?? "";
  const role = el.getAttribute("role") ?? "";
  const tag = (el.tagName ?? "").toUpperCase();
  if (component === "drawer") {
    return (
      slot === "drawer" ||
      slot === "drawer-content" ||
      slot === "drawer-trigger"
    );
  }
  if (component === "popover") {
    return (
      slot === "popover" ||
      slot === "popover-content" ||
      slot === "popover-trigger"
    );
  }
  if (slot === component || slot.startsWith(`${component}-`)) {
    return true;
  }
  switch (component) {
    case "button":
      return tag === "BUTTON" || role === "button";
    case "transcript-stream":
      return role === "grid";
    case "switch":
      return role === "switch";
    case "radio-group":
      return role === "radiogroup";
    case "select":
      return (
        slot === "select-trigger" ||
        slot === "select-item" ||
        role === "combobox" ||
        role === "listbox"
      );
    case "tabs":
      return role === "tablist" || role === "tab";
    default:
      return slot.length > 0 || role.length > 0 || tag === "BUTTON";
  }
}

type GuardDecision = {
  readonly kind: ConfirmDecisionKind;
  readonly reason: string;
};

function evaluateRiskElement(
  el: QueryableElement,
  targetName: string,
): GuardDecision | "safe" {
  const risk = el.getAttribute(AGENT_RISK_ATTR);
  const confirmAttr = el.getAttribute(AGENT_CONFIRM_ATTR);
  const confirmText =
    confirmAttr !== null && confirmAttr.trim().length > 0
      ? confirmAttr.trim()
      : undefined;

  switch (risk) {
    case "destructive":
      return {
        kind: "destructive-action",
        reason:
          confirmText ??
          `Destructive action "${targetName}" requires explicit Vault owner confirmation`,
      };
    case "policy-lowering":
    case "confirm-privacy":
      return {
        kind: "policy-lowering",
        reason:
          confirmText ??
          `Policy-lowering action "${targetName}" requires explicit Vault owner confirmation`,
      };
    case "safe":
      if (confirmText !== undefined) {
        return {
          kind: "explicit-confirm-attr",
          reason: confirmText,
        };
      }
      return "safe";
    default:
      if (confirmText !== undefined) {
        return {
          kind: "explicit-confirm-attr",
          reason: confirmText,
        };
      }
      return {
        kind: "unclassified-action",
        reason: `Unclassified action "${targetName}" lacks data-agent-risk="safe" and requires explicit Vault owner confirmation`,
      };
  }
}

function evaluateMatchedElements(
  matches: readonly QueryableElement[],
  targetName: string,
): GuardDecision | undefined {
  if (matches.length === 0) {
    return {
      kind: "unclassified-action",
      reason: `Unclassified action "${targetName}" lacks data-agent-risk="safe" and requires explicit Vault owner confirmation`,
    };
  }
  for (const el of matches) {
    const verdict = evaluateRiskElement(el, targetName);
    if (verdict !== "safe") {
      return verdict;
    }
  }
  return undefined;
}

function inspectActionRiskInDom(step: AgentAction): GuardDecision | undefined {
  const targetName = step.label ?? step.ref;
  const doc: unknown = Reflect.get(globalThis, "document");
  if (!isQueryableDocument(doc)) {
    return {
      kind: "unclassified-action",
      reason: `Unclassified action "${targetName}" lacks data-agent-risk="safe" and requires explicit Vault owner confirmation`,
    };
  }

  if (step.component === "command" && step.action === "run") {
    const targetId =
      typeof step.args[0] === "string" ? step.args[0] : undefined;
    const matched: QueryableElement[] = [];
    for (const el of doc.querySelectorAll(`[${AGENT_COMMAND_ID_ATTR}]`)) {
      const id = el.getAttribute(AGENT_COMMAND_ID_ATTR);
      const isTarget =
        targetId !== undefined
          ? id === targetId
          : el.hasAttribute("data-highlighted");
      if (isTarget) {
        matched.push(el);
      }
    }
    return evaluateMatchedElements(matched, targetId ?? targetName);
  }

  if (step.component === "command" && step.action === "setQuery") {
    const inputs = [...doc.querySelectorAll('[data-slot="command-input"]')];
    return evaluateMatchedElements(inputs, targetName);
  }

  if (
    step.component === "select" &&
    step.action === "setValue" &&
    typeof step.args[0] === "string"
  ) {
    const argValue = step.args[0];
    const matchedItems: QueryableElement[] = [];
    for (const el of doc.querySelectorAll('[data-slot="select-item"]')) {
      const itemValue = el.getAttribute("data-value");
      if (
        itemValue === argValue ||
        elementAccessibleLabel(el) === normalizeLabel(argValue)
      ) {
        matchedItems.push(el);
      }
    }
    if (matchedItems.length > 0) {
      return evaluateMatchedElements(matchedItems, argValue);
    }
  }

  const wantedLabel = normalizeLabel(step.label ?? step.ref);
  const candidates = doc.querySelectorAll(
    "[data-slot], button, [role], input, select, textarea",
  );
  const matched: QueryableElement[] = [];
  for (const el of candidates) {
    if (!elementMatchesComponent(el, step.component)) continue;
    if (elementAccessibleLabel(el) === wantedLabel) {
      matched.push(el);
    }
  }
  return evaluateMatchedElements(matched, targetName);
}

export function classifyGuardedAction(
  step: AgentAction,
  explicitRisk?: AgentActionRisk,
): GuardDecision | undefined {
  for (const arg of step.args) {
    if (typeof arg === "string" && POLICY_LOWERING_VALUES.has(arg)) {
      return {
        kind: "policy-lowering",
        reason: `Lowering recording policy to ${arg} requires explicit Vault owner confirmation`,
      };
    }
  }

  if (step.action === "expect") {
    if (step.confirm !== undefined && step.confirm.trim().length > 0) {
      return {
        kind: "explicit-confirm-attr",
        reason: step.confirm,
      };
    }
    return undefined;
  }

  if (explicitRisk !== undefined) {
    switch (explicitRisk) {
      case "safe":
        if (step.confirm !== undefined && step.confirm.trim().length > 0) {
          return {
            kind: "explicit-confirm-attr",
            reason: step.confirm,
          };
        }
        return undefined;
      case "policy-lowering":
      case "confirm-privacy":
        return {
          kind: "policy-lowering",
          reason:
            step.confirm !== undefined && step.confirm.trim().length > 0
              ? step.confirm
              : `Policy-lowering action "${step.label ?? step.ref}" requires explicit Vault owner confirmation`,
        };
      case "destructive":
        return {
          kind: "destructive-action",
          reason:
            step.confirm !== undefined && step.confirm.trim().length > 0
              ? step.confirm
              : `Destructive action "${step.label ?? step.ref}" requires explicit Vault owner confirmation`,
        };
      default: {
        const exhaustive: never = explicitRisk;
        return exhaustive;
      }
    }
  }

  const domDecision = inspectActionRiskInDom(step);
  if (domDecision !== undefined) {
    if (
      domDecision.kind === "unclassified-action" &&
      step.confirm !== undefined &&
      step.confirm.trim().length > 0
    ) {
      return {
        kind: "explicit-confirm-attr",
        reason: step.confirm,
      };
    }
    return domDecision;
  }

  if (step.confirm !== undefined && step.confirm.trim().length > 0) {
    return {
      kind: "explicit-confirm-attr",
      reason: step.confirm,
    };
  }

  return undefined;
}

type UnderlyingAgent = ReturnType<typeof createAgent>;

export type AgentActResult = Awaited<ReturnType<UnderlyingAgent["act"]>>;
export type AgentQueryResult = Awaited<ReturnType<UnderlyingAgent["query"]>>;

export type AgentBridge = {
  readonly snapshot: () => AgentComponent[];
  readonly act: (
    input: { readonly steps: AgentStep[] },
    options?: { readonly signal?: AbortSignal },
  ) => Promise<AgentActResult>;
  readonly query: (input: {
    readonly text?: string;
    readonly within?: string;
    readonly kind?: string;
    readonly closed?: boolean;
    readonly from?: number;
  }) => Promise<AgentQueryResult>;
  readonly subscribe: (
    listener: (change: ObservedChange) => void,
  ) => () => void;
  readonly tools: UnderlyingAgent["tools"];
  readonly registerWebMcp: (options?: {
    readonly allow?: (
      step: AgentAction,
      context: { readonly signal: AbortSignal },
    ) => boolean | Promise<boolean>;
  }) => () => void;
  readonly blockedEvents: () => readonly AgentBlockedEvent[];
  readonly clearBlockedEvents: () => void;
};

export function createAgentBridge(options?: AgentBridgeOptions): AgentBridge {
  const blocked: AgentBlockedEvent[] = [];

  const gatedAllow = async (
    step: AgentAction,
    context: { signal: AbortSignal },
  ): Promise<boolean> => {
    const guarded = classifyGuardedAction(step);
    if (guarded !== undefined) {
      if (options?.onConfirm === undefined) {
        blocked.push({
          ref: step.ref,
          component: step.component,
          label: step.label,
          action: step.action,
          args: [...step.args],
          kind: guarded.kind,
          reason: guarded.reason,
        });
        return false;
      }
      const approved = await options.onConfirm(
        { step, kind: guarded.kind, reason: guarded.reason },
        context,
      );
      if (!approved) {
        blocked.push({
          ref: step.ref,
          component: step.component,
          label: step.label,
          action: step.action,
          args: [...step.args],
          kind: guarded.kind,
          reason: guarded.reason,
        });
        return false;
      }
    }

    if (options?.allow !== undefined) {
      return await options.allow(step, context);
    }
    return true;
  };

  const agentOptions: Parameters<typeof createAgent>[0] =
    options?.timeoutMs !== undefined
      ? { allow: gatedAllow, timeout: options.timeoutMs }
      : { allow: gatedAllow };

  const underlying = createAgent(agentOptions);

  return {
    snapshot: () => underlying.snapshot(),

    act: (input, actOptions) => {
      const steps = [...input.steps];
      if (actOptions?.signal !== undefined) {
        return underlying.act({ steps }, { signal: actOptions.signal });
      }
      return underlying.act({ steps });
    },

    query: (input) => {
      const params: Parameters<UnderlyingAgent["query"]>[0] = {};
      if (input.text !== undefined) params.text = input.text;
      if (input.within !== undefined) params.within = input.within;
      if (input.kind !== undefined) params.kind = input.kind;
      if (input.closed !== undefined) params.closed = input.closed;
      if (input.from !== undefined) params.from = input.from;
      return underlying.query(params);
    },

    subscribe: (listener) => underlying.subscribe(listener),

    tools: underlying.tools,

    registerWebMcp: (webMcpOptions) =>
      registerTools(underlying, {
        allow: async (step, context) => {
          if (webMcpOptions?.allow !== undefined) {
            return await webMcpOptions.allow(step, context);
          }
          return true;
        },
      }),

    blockedEvents: () => [...blocked],

    clearBlockedEvents: () => {
      blocked.length = 0;
    },
  };
}

const AgentBridgeContext = createContext<AgentBridge | undefined>(undefined);

export type AgentBridgeProviderProps = {
  readonly bridge?: AgentBridge;
  readonly options?: AgentBridgeOptions;
  readonly children?: ReactNode;
};

export function AgentBridgeProvider({
  bridge,
  options,
  children,
}: AgentBridgeProviderProps) {
  const ownedRef = useRef<AgentBridge | undefined>(undefined);
  if (bridge === undefined && ownedRef.current === undefined) {
    ownedRef.current = createAgentBridge(options);
  }
  const resolved = bridge ?? ownedRef.current;
  return createElement(
    AgentBridgeContext.Provider,
    { value: resolved },
    children,
  );
}

export function useAgentBridge(): AgentBridge | undefined {
  return useContext(AgentBridgeContext);
}

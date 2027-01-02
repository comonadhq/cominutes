import { expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement, isValidElement, type ReactNode } from "react";

interface NativeProps {
  children?: ReactNode;
  accessibilityLabel?: string;
  disabled?: boolean;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
  data?: readonly { title: string }[];
}

function container(
  value: unknown,
): value is Parameters<typeof import("react-dom/client").createRoot>[0] {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodeType" in value &&
    value.nodeType === 1
  );
}

async function withApp(
  run: (controls: {
    press(label: string): Promise<void>;
    enter(label: string, text: string): Promise<void>;
    node: { readonly textContent: string | null };
    setScan(value: unknown): void;
    unmountOnRecord(): void;
  }) => Promise<void>,
) {
  const host = new Window();
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: host,
    document: host.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }
  const actions = new Map<string, NativeProps>();
  function native(props: NativeProps) {
    const { children, accessibilityLabel: label, data } = props;
    if (label) actions.set(label, props);
    if (
      props.onPress &&
      isValidElement<{ children: unknown }>(children) &&
      typeof children.props.children === "string" &&
      children.props.children !== "Record"
    )
      actions.set(children.props.children, props);
    return createElement(
      "div",
      null,
      data?.map((row) => row.title).join(",") ?? children,
    );
  }
  let scanned: unknown;
  mock.module("react-native", () => ({
    View: native,
    Text: native,
    Pressable: native,
    ScrollView: native,
    FlatList: native,
    TextInput: native,
    SafeAreaView: native,
    useColorScheme: () => "dark",
    NativeModules: {
      CoMinutesCamera: {
        async scanQRCode() {
          if (scanned === undefined) throw Error("unavailable");
          return scanned;
        },
      },
    },
  }));
  const { App } = await import("../App");
  const { createRoot } = await import("react-dom/client");
  const node = host.document.createElement("div");
  function mount(value: unknown) {
    if (!container(value)) throw Error("missing container");
    return createRoot(value);
  }
  const root = mount(node);
  async function press(label: string) {
    const button = actions.get(label);
    if (!button?.onPress) throw Error("missing control " + label);
    expect(button.disabled ?? false).toBe(false);
    await act(async () => {
      button.onPress?.();
    });
  }
  async function enter(label: string, text: string) {
    await act(async () => {
      actions.get(label)?.onChangeText?.(text);
    });
  }
  try {
    await act(async () => {
      root.render(createElement(App, {}));
    });
    await run({
      press,
      enter,
      node,
      setScan(value) {
        scanned = value;
      },
      unmountOnRecord() {
        const button = actions.get("Record");
        if (!button?.onPress) throw Error("missing control");
        act(() => {
          button.onPress?.();
          root.unmount();
        });
      },
    });
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await host.happyDOM.close();
  }
}

test("the zero-prop app records, searches and reviews a Hub invitation", () =>
  withApp(async ({ press, enter, node, setScan }) => {
    await press("Record");
    expect(node.textContent).toContain("Recording");
    await act(async () => {
      await Bun.sleep(1150);
    });
    expect(node.textContent).toContain("00:01");
    await press("Stop and save");
    await press("Meetings");
    expect(node.textContent).toContain("Meeting 1");
    await enter("Search meetings", "unknown");
    expect(node.textContent).not.toContain("Meeting 1");
    await enter("Search meetings", "meeting");
    expect(node.textContent).toContain("Meeting 1");
    await press("Hub");
    expect(node.textContent).toContain("in memory");
    await press("Scan QR code");
    expect(node.textContent).toContain("Camera unavailable");
    setScan({
      hubUrl: "https://scan.example.test",
      hubPublicKeyHex: "cd".repeat(32),
      pairingCode: "000001",
      expiresAtMs: Date.now() + 60000,
    });
    await press("Scan QR code");
    expect(node.textContent).toContain("https://scan.example.test");
    await press("Cancel");
    await enter("Hub invitation", "123456");
    await press("Review invitation");
    expect(node.textContent).toContain("Confirm Hub");
    await press("Cancel");
    await enter(
      "Hub invitation",
      JSON.stringify({
        hubUrl: "https://hub.example.test",
        hubPublicKeyHex: "ab".repeat(32),
        pairingCode: "ABC123",
        expiresAtMs: Date.now() + 60000,
      }),
    );
    await press("Review invitation");
    await press("Confirm Hub");
    expect(node.textContent).toContain(
      "Pairing preview for https://hub.example.test",
    );
    expect(node.textContent).not.toContain("ABC123");
  }));

test.each(["Starting", "Recording"])(
  "unmount during %s clears the preview interval",
  async (stage) => {
    const started = spyOn(globalThis, "setInterval");
    const stopped = spyOn(globalThis, "clearInterval");
    try {
      await withApp(async ({ press, node, unmountOnRecord }) => {
        if (stage === "Starting") unmountOnRecord();
        else {
          await press("Record");
          expect(node.textContent).toContain("Recording");
        }
      });
      const active = () =>
        started.mock.results.filter(
          (timer, i) =>
            started.mock.calls[i]?.[1] === 200 &&
            !stopped.mock.calls.some(([id]) => id === timer.value),
        ).length;
      const afterUnmount = active();
      await Bun.sleep(260);
      expect(started.mock.calls.filter((args) => args[1] === 200)).toHaveLength(
        1,
      );
      expect([afterUnmount, active()]).toEqual([0, 0]);
    } finally {
      for (const timer of started.mock.results)
        if (timer.type === "return") clearInterval(timer.value);
      started.mockRestore();
      stopped.mockRestore();
    }
  },
);

test("the default controller recovers an interrupted local capture and indexes it", async () => {
  const { createDefaultMobileRuntime } =
    await import("../src/runtime/default-runtime");
  const { createLocalStorage } = await import("../src/runtime/local-storage");
  const { silence } = await import("./synthetic-opus");
  const { sessionMeta } = await import("../src/recording/state-machine");
  const { createHash } = await import("node:crypto");
  const storage = createLocalStorage();
  const meta = sessionMeta("interrupted", 2000);
  if (!meta.ok) throw Error(meta.error);
  await storage.createDirectoryExclusive("interrupted");
  await storage.writeExclusive(
    "interrupted/mobile-session.json",
    new TextEncoder().encode(JSON.stringify(meta.value)),
  );
  const chunk = silence(1);
  await storage.writeExclusive("interrupted/chunk-000001.ogg", chunk.bytes);
  const runtime = createDefaultMobileRuntime({ storage });
  const report = await runtime.supervisor.recoverInterruptedSessions();
  expect(report.recordings).toMatchObject([
    {
      sessionId: "interrupted",
      blobId: createHash("sha256").update(chunk.bytes).digest("hex"),
    },
  ]);
  expect(runtime.meetings()).toMatchObject([
    { id: "interrupted", durationMs: 2000 },
  ]);
  expect(await storage.listSessions()).toEqual([]);
});

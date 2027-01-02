import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  NativeModules,
  Pressable,
  SafeAreaView,
  Text,
  View,
  useColorScheme,
} from "react-native";
import {
  MobileHubPairingStateMachine as pair,
  isPairingCode,
  type HubInvitation,
  type MobileHubPairingState,
  type MobileSecureCredentialStore,
} from "./src/pairing";
import { createMobileCaptureSupervisor } from "./src/recording/supervisor";
import {
  createDefaultMobileRuntime,
  scanHubQr,
  previewPairingCode,
} from "./src/runtime/default-runtime";
import { MeetingsScreen, PairingScreen, RecordScreen } from "./src/screens";
import {
  notificationActions,
  type Meeting,
  type SearchTranscripts,
} from "./src/screens/view-models";
import { mobileTheme } from "./src/theme";

type CaptureClient = {
  services: Parameters<typeof createMobileCaptureSupervisor>[0];
  nextSessionId: () => string;
  levels: readonly number[];
  notification?: (
    actions: ReturnType<typeof notificationActions>,
    stop: () => void,
  ) => () => void;
};

type PairingClient = {
  credentialMode?: "memory" | "secure";
  scan?: () => Promise<unknown>;
  resolveCode: (code: string) => Promise<unknown>;
  exchange: (invitation: HubInvitation) => Promise<string>;
  credentials: MobileSecureCredentialStore;
};

type AppProps = {
  capture?: CaptureClient;
  pairing?: PairingClient;
  meetings?: readonly Meeting[];
  search?: SearchTranscripts;
  onOpen?: (meeting: Meeting) => void;
  haptic?: () => void;
};

const tabs = ["Record", "Meetings", "Hub"] satisfies (
  "Record" | "Meetings" | "Hub"
)[];

export function App({
  capture,
  pairing: suppliedPairing,
  meetings,
  search,
  onOpen,
  haptic = () => {},
}: AppProps) {
  const theme = mobileTheme(useColorScheme() === "light" ? "light" : "dark");
  const { palette, spacing, caption } = theme;
  const [tab, setTab] = useState<(typeof tabs)[number]>("Record");
  const [query, setQuery] = useState("");
  const [code, setCode] = useState("");
  const [hub, setHub] = useState<MobileHubPairingState>({ kind: "Unpaired" });
  const [pairingBusy, setPairingBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const mountedRef = useRef(false);
  const [runtime] = useState(createDefaultMobileRuntime);
  const services = capture?.services;
  const supervisor = useMemo(
    () =>
      services ? createMobileCaptureSupervisor(services) : runtime.supervisor,
    [services, runtime],
  );
  const state = useSyncExternalStore(supervisor.subscribe, supervisor.state);
  const localMeetings = useSyncExternalStore(
    runtime.subscribe,
    runtime.meetings,
  );
  const pairing: PairingClient = suppliedPairing ?? runtime.pairing;
  const scan =
    pairing.scan ?? (() => scanHubQr(NativeModules?.CoMinutesCamera));
  const mode =
    tab === "Hub"
      ? !suppliedPairing
        ? `Pairing preview · No Hub connection. Credentials stay in memory. Try code ${previewPairingCode}.`
        : pairing.credentialMode === "secure"
          ? "Credentials use secure device storage."
          : pairing.credentialMode === "memory"
            ? "Credentials stay in memory."
            : ""
      : capture
        ? ""
        : "Preview · Simulated audio and levels. Meetings stay in memory. The microphone is off.";
  const notification = capture?.notification;

  useEffect(() => {
    mountedRef.current = true;
    let mounted = true;
    void supervisor.recoverInterruptedSessions().then(
      (report) => {
        if (mounted && report.failures.length)
          setNotice("Some recordings could not be recovered.");
      },
      () => {
        if (mounted) setNotice("Recording storage is unavailable.");
      },
    );
    return () => {
      mounted = false;
      mountedRef.current = false;
      if (supervisor === runtime.supervisor) runtime.dispose();
    };
  }, [supervisor, runtime]);

  useEffect(() => {
    if (!notification) return;
    return notification(notificationActions(state.kind), () => {
      void supervisor.stopAndSeal();
    });
  }, [supervisor, notification, state.kind]);

  async function record() {
    if (saving) return;
    setSaving(true);
    setNotice("");
    try {
      const result =
        state.kind === "Recording"
          ? await supervisor.stopAndSeal()
          : await supervisor.start(
              capture ? capture.nextSessionId() : runtime.nextSessionId(),
            );
      if (mountedRef.current && !result.ok)
        setNotice("Recording failed · " + result.error);
    } catch {
      if (mountedRef.current) setNotice("Recording is unavailable.");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  async function review(scan?: () => Promise<unknown>) {
    const scanning = pair(hub, { kind: "Scan" });
    setHub(scanning);
    setPairingBusy(true);
    setCode("");
    setNotice("");
    try {
      const text = code.trim();
      const raw = scan
        ? await scan()
        : isPairingCode(text)
          ? await pairing.resolveCode(text)
          : text;
      if (mountedRef.current)
        setHub(pair(scanning, { kind: "Read", raw, nowMs: Date.now() }));
    } catch {
      if (!mountedRef.current) return;
      if (scan)
        setNotice("Camera unavailable. Paste a QR invitation or enter a code.");
      setHub(pair(scanning, { kind: "Failed" }));
    } finally {
      if (mountedRef.current) setPairingBusy(false);
    }
  }

  async function confirm() {
    if (hub.kind !== "Confirming") return;
    setPairingBusy(true);
    try {
      const next = pair(hub, { kind: "Confirmed", nowMs: Date.now() });
      if (next.kind !== "Paired") {
        setHub(next);
        return;
      }
      const credential = await pairing.exchange(hub.invitation);
      if (!mountedRef.current) return;
      if (!credential) {
        setHub(pair(hub, { kind: "Failed" }));
        return;
      }
      await pairing.credentials.setItem(
        "vault-hub",
        JSON.stringify({ ...next, credential }),
      );
      if (mountedRef.current) setHub(next);
    } catch {
      if (mountedRef.current) setHub(pair(hub, { kind: "Failed" }));
    } finally {
      if (mountedRef.current) setPairingBusy(false);
    }
  }

  function screen() {
    switch (tab) {
      case "Record":
        return (
          <RecordScreen
            theme={theme}
            haptic={haptic}
            state={state}
            levels={
              capture?.levels ??
              runtime.levels(state.kind === "Recording" ? state.sequence : 0)
            }
            available={true}
            preview={!capture}
            busy={saving}
            onRecord={() => void record()}
          />
        );
      case "Meetings":
        return (
          <MeetingsScreen
            theme={theme}
            haptic={haptic}
            meetings={meetings ?? localMeetings}
            query={query}
            onQuery={setQuery}
            search={search}
            onOpen={onOpen}
          />
        );
      case "Hub":
        return (
          <PairingScreen
            theme={theme}
            haptic={haptic}
            state={hub}
            code={code}
            onChange={setCode}
            onScan={() => void review(scan)}
            preview={!suppliedPairing}
            busy={pairingBusy}
            onSubmit={() =>
              void (hub.kind === "Confirming" ? confirm() : review())
            }
            onCancel={() => setHub(pair(hub, { kind: "Cancel" }))}
          />
        );
      default: {
        const unhandled: never = tab;
        return unhandled;
      }
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: palette.canvas }}>
      {mode ? (
        <Text
          style={[
            caption,
            { padding: spacing[3], backgroundColor: palette.surface },
          ]}
        >
          {mode}
        </Text>
      ) : null}
      {screen()}
      {notice ? (
        <Text
          accessibilityRole="alert"
          style={[
            caption,
            { color: palette.accentText.recording, padding: spacing[3] },
          ]}
        >
          {notice}
        </Text>
      ) : null}
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          backgroundColor: palette.surface,
          borderTopWidth: 1,
          borderColor: palette.border,
        }}
      >
        {tabs.map((name) => (
          <Pressable
            key={name}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === name }}
            onPress={() => {
              haptic();
              setTab(name);
            }}
            style={({ pressed }) => ({
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              minHeight: spacing[12],
              backgroundColor:
                pressed || tab === name
                  ? palette.interactive.activeRowBg
                  : palette.surface,
            })}
          >
            <Text
              style={[
                theme.body,
                {
                  color:
                    tab === name ? palette.textPrimary : palette.textSecondary,
                },
              ]}
            >
              {name}
            </Text>
          </Pressable>
        ))}
      </View>
    </SafeAreaView>
  );
}

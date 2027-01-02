import { expect, test, mock } from "bun:test";
import { DesignTokens } from "@cominutes/ui/tokens";
import { mobileTheme } from "../src/theme";
import {
  createMemoryCredentialStore,
  parseHubPairingQrPayload,
  MobileHubPairingStateMachine,
} from "../src/pairing";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { buildFts5Query } from "@cominutes/core";
import {
  filterMeetings,
  formatOffset,
  notificationActions,
  policyPills,
  recordTrigger,
  waveformBars,
} from "../src/screens/view-models";
import { isValidElement } from "react";

test("native styles keep both palettes, tabular numbers and legible local policy text", () => {
  for (const mode of ["light", "dark"] satisfies ("light" | "dark")[]) {
    const theme = mobileTheme(mode);
    expect(theme.palette).toBe(DesignTokens.palettes[mode]);
    expect(theme.timer.fontVariant).toEqual(["tabular-nums"]);
    expect(theme.timer.fontFamily).toBe(
      DesignTokens.typography.fontFamily.nativeMono,
    );
    expect(theme.visibility().accent).toBe(DesignTokens.accents.localOnly);
    expect(theme.inference().color).toBe(theme.palette.accentText.localOnly);
  }
});

const invite = {
  hubUrl: "https://hub.example.test",
  hubPublicKeyHex: "ab".repeat(32),
  pairingCode: "123456",
  expiresAtMs: 1000,
};

test("QR and short-code responses accept TLS and exact loopback hosts only", () => {
  for (const hubUrl of [
    invite.hubUrl,
    "http://localhost:8080",
    "http://127.0.0.1",
    "http://[::1]:8000",
  ]) {
    expect(
      parseHubPairingQrPayload(JSON.stringify({ ...invite, hubUrl }), 999),
    ).toEqual({ ok: true, value: { ...invite, hubUrl } });
  }
  for (const hubUrl of [
    "http://hub.example.test",
    "http://localhost.invalid",
    "http://127.1",
    "http://2130706433",
    "ftp://localhost",
    "https://user:pass@localhost",
    "https://@hub.test",
    "https://hub.test#",
    "https://hub.test#token",
    "https:///",
    "https://hub.test\\@other.test",
  ]) {
    expect(parseHubPairingQrPayload({ ...invite, hubUrl }, 0).ok).toBe(false);
  }
  for (const raw of [
    null,
    "{",
    [],
    { ...invite, hubPublicKeyHex: "f".repeat(63) },
    { ...invite, hubPublicKeyHex: "x".repeat(64) },
    { ...invite, pairingCode: " " },
    { ...invite, pairingCode: "12" },
    { ...invite, expiresAtMs: Infinity },
    { ...invite, expiresAtMs: 100 },
  ]) {
    expect(parseHubPairingQrPayload(raw, 100).ok).toBe(false);
  }
  expect(parseHubPairingQrPayload(invite, NaN).ok).toBe(false);
});

test("only a current, confirmed invitation pairs and no code survives pairing", async () => {
  const step = MobileHubPairingStateMachine;
  const scanning = step({ kind: "Unpaired" }, { kind: "Scan" });
  expect(step(scanning, { kind: "Confirmed", nowMs: 1 }).kind).toBe(
    "PairingError",
  );
  const confirming = step(scanning, { kind: "Read", raw: invite, nowMs: 1 });
  expect(confirming.kind).toBe("Confirming");
  expect(step(confirming, { kind: "Confirmed", nowMs: 1000 }).kind).toBe(
    "PairingError",
  );
  const paired = step(confirming, { kind: "Confirmed", nowMs: 2 });
  expect(paired).toEqual({
    kind: "Paired",
    hubUrl: invite.hubUrl,
    hubPublicKeyHex: invite.hubPublicKeyHex,
  });
  expect(step(scanning, { kind: "Cancel" })).toEqual({ kind: "Unpaired" });
  const store = createMemoryCredentialStore();
  await store.setItem("test", "synthetic");
  expect(await store.getItem("test")).toBe("synthetic");
  await store.deleteItem("test");
  expect(await store.getItem("test")).toBeNull();
});

test("all mobile source files stay native and use only the token entry point", () => {
  const root = join(import.meta.dir, "..");
  const files = readdirSync(join(root, "src"), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name));
  files.push(join(root, "App.tsx"));
  expect(files).toContain(join(root, "src/screens/index.tsx"));
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    expect(source).not.toMatch(
      /["'`](?:react-dom|@ui-sdk|effect|@effect)(?:["'`/])|\b(?:window|document|HTMLElement)\b/,
    );
    expect(source).not.toMatch(/["'`]@cominutes\/ui(?!\/tokens["'`])/);
  }
});

test("record, meter, notification and time labels follow capture state", () => {
  expect(recordTrigger("Idle")).toMatchObject({
    action: "start",
    disabled: false,
  });
  expect(recordTrigger("Starting").disabled).toBe(true);
  expect(recordTrigger("Recording").action).toBe("stop");
  expect(notificationActions("Recording")).toEqual([
    { action: "stop", label: "Stop and save" },
  ]);
  expect(notificationActions("Sealed")).toEqual([]);
  expect(waveformBars([-1, 0.25, 2, NaN, Infinity])).toEqual([
    0, 0.25, 1, 0, 0,
  ]);
  expect(formatOffset(3661999)).toBe("1:01:01");
  expect(formatOffset(-1)).toBe("00:00");
  expect(policyPills(mobileTheme("light")).map((pill) => pill.value)).toEqual([
    "LocalOnly",
    "LocalOnly",
  ]);
});

test("meeting search combines local FTS5 transcript matches with title and visibility filters", () => {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE VIRTUAL TABLE transcript_fts USING fts5(recording_id UNINDEXED, body); INSERT INTO transcript_fts VALUES ('a','Project briefing'), ('b','Design meeting')",
    );
    const search = (query: string) => {
      const match = buildFts5Query(query);
      if (!match.ok) return new Set<string>();
      return new Set(
        db
          .query<{ recording_id: string }, [string]>(
            "SELECT recording_id FROM transcript_fts WHERE transcript_fts MATCH ?",
          )
          .all(match.value)
          .map((row) => row.recording_id),
      );
    };
    const meetings = [
      { id: "a", title: "Launch", durationMs: 2000 },
      {
        id: "b",
        title: "Project meeting",
        durationMs: 3000,
        visibility: "HubMcpOnly",
      },
    ] satisfies Parameters<typeof filterMeetings>[0];
    expect(filterMeetings(meetings, " PROJ ", search)).toEqual(meetings);
    expect(filterMeetings(meetings, "proj", search, "LocalOnly")).toEqual(
      meetings.slice(0, 1),
    );
    expect(filterMeetings(meetings, "brief", search)).toEqual(
      meetings.slice(0, 1),
    );
    expect(filterMeetings(meetings, "unrelated", search)).toEqual([]);
  } finally {
    db.close();
  }
});

test("the native recording button dispatches one gesture and haptic without a native runtime", async () => {
  mock.module("react-native", () => ({
    NativeModules: {},
    View: "View",
    Text: "Text",
    Pressable: "Pressable",
    TextInput: "TextInput",
    ScrollView: "ScrollView",
    FlatList: "FlatList",
    SafeAreaView: "SafeAreaView",
    useColorScheme: () => "dark",
  }));
  const { RecordScreen } = await import("../src/screens");
  const events: string[] = [];
  const screen = RecordScreen({
    theme: mobileTheme("dark"),
    state: { kind: "Idle" },
    levels: [],
    available: true,
    busy: false,
    onRecord: () => events.push("start"),
    haptic: () => events.push("tap"),
  });
  if (!isValidElement<{ children: unknown[] }>(screen))
    throw Error("missing recorder");
  const trigger = screen.props.children.at(-1);
  if (
    !isValidElement<{
      onPress: () => void;
      accessibilityLabel: string;
      disabled: boolean;
    }>(trigger)
  )
    throw Error("missing trigger");
  expect(trigger.props.accessibilityLabel).toBe("Record");
  expect(trigger.props.disabled).toBe(false);
  trigger.props.onPress();
  expect(events).toEqual(["tap", "start"]);
});

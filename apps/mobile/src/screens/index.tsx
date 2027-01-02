import {
  FlatList,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import type { MobileHubPairingState } from "../pairing";
import type { MobileCaptureState } from "../recording/types";
import type { MobileTheme } from "../theme";
import {
  filterMeetings,
  formatOffset,
  policyPills,
  recordTrigger,
  waveformBars,
  type Meeting,
  type SearchTranscripts,
} from "./view-models";

type Screen = {
  theme: MobileTheme;
  haptic: () => void;
};

function Policies({
  theme,
  meeting,
}: {
  theme: MobileTheme;
  meeting?: Meeting;
}) {
  const { spacing, radii, palette, caption } = theme;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing[2] }}>
      {policyPills(theme, meeting).map((pill) => (
        <View
          key={pill.label}
          style={{
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: palette.elevated,
            gap: spacing[1],
            borderRadius: radii.full,
            paddingHorizontal: spacing[3],
            paddingVertical: spacing[1],
          }}
        >
          <View
            style={{
              width: spacing[2],
              height: spacing[2],
              borderRadius: radii.full,
              backgroundColor: pill.accent,
            }}
          />
          <Text style={[caption, { color: pill.color }]}>
            {pill.label} · {pill.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

type RecordProps = Screen & {
  state: MobileCaptureState;
  levels: readonly number[];
  available: boolean;
  preview?: boolean;
  busy: boolean;
  onRecord: () => void;
};

export function RecordScreen({
  theme,
  state,
  levels,
  available,
  preview,
  busy,
  onRecord,
  haptic,
}: RecordProps) {
  const { palette, spacing, radii, caption, body, title, timer } = theme;
  const trigger = recordTrigger(state.kind);
  const live = state.kind === "Recording";
  const duration = live
    ? state.durationMs
    : state.kind === "Sealed"
      ? state.recording.durationMs
      : 0;
  const bars = waveformBars(live ? levels : []);
  const disabled = busy || trigger.disabled || !available;
  return (
    <View style={{ flex: 1, padding: spacing[5], gap: spacing[4] }}>
      <Text style={title}>Recorder</Text>
      <Policies theme={theme} />
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: spacing[4],
        }}
      >
        <Text
          style={[body, live && { color: palette.accentText.recording }]}
          accessibilityLiveRegion="polite"
        >
          {state.kind === "Failed"
            ? "Recording failed · " + state.error
            : state.kind === "Sealed"
              ? preview
                ? "Saved in memory"
                : "Saved on this device"
              : live
                ? "Recording"
                : preview
                  ? "Simulated audio"
                  : "Microphone"}
        </Text>
        <Text style={timer}>{formatOffset(duration)}</Text>
        <View
          accessible
          accessibilityLabel={preview ? "Simulated level" : "Microphone level"}
          style={{
            width: "100%",
            height: spacing[16],
            flexDirection: "row",
            gap: spacing[1],
            alignItems: "center",
          }}
        >
          {Array.from({ length: 32 }, (_, i) => (
            <View
              key={i}
              style={{
                flex: 1,
                borderRadius: radii.full,
                backgroundColor: live
                  ? palette.accentText.recording
                  : palette.borderStrong,
                height:
                  spacing[1] +
                  (bars[i + bars.length - 32] ?? 0) *
                    (spacing[16] - spacing[1]),
              }}
            />
          ))}
        </View>
        <Text style={caption}>
          {available
            ? "48 kHz · Ogg Opus"
            : "Microphone capture is unavailable in this build."}
        </Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={trigger.label}
        disabled={disabled}
        onPress={() => {
          haptic();
          onRecord();
        }}
        style={({ pressed }) => ({
          backgroundColor: pressed ? palette.elevated : palette.surface,
          padding: spacing[4],
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
          gap: spacing[3],
          borderRadius: radii.full,
          borderWidth: 1,
          borderColor: palette.borderStrong,
        })}
      >
        <View
          style={{
            width: spacing[6],
            height: spacing[6],
            borderRadius: live ? radii.sm : radii.full,
            backgroundColor: disabled
              ? palette.textMuted
              : palette.accentText.recording,
          }}
        />
        <Text style={body}>{busy && live ? "Saving…" : trigger.label}</Text>
      </Pressable>
    </View>
  );
}

type MeetingsProps = Screen & {
  meetings: readonly Meeting[];
  query: string;
  onQuery: (query: string) => void;
  search: SearchTranscripts | undefined;
  onOpen: ((meeting: Meeting) => void) | undefined;
};

export function MeetingsScreen({
  theme,
  meetings,
  query,
  onQuery,
  search,
  onOpen,
  haptic,
}: MeetingsProps) {
  const { spacing, radii, palette, body, caption, title } = theme;
  return (
    <View style={{ flex: 1, gap: spacing[4], padding: spacing[5] }}>
      <Text style={title}>Meetings</Text>
      <TextInput
        accessibilityLabel="Search meetings"
        placeholder={search ? "Search titles and transcripts" : "Search titles"}
        placeholderTextColor={palette.textMuted}
        value={query}
        onChangeText={onQuery}
        returnKeyType="search"
        style={[
          body,
          {
            backgroundColor: palette.elevated,
            borderRadius: radii.lg,
            padding: spacing[3],
          },
        ]}
      />
      <FlatList
        data={filterMeetings(meetings, query, search)}
        keyExtractor={(item) => item.id}
        ListEmptyComponent={
          <Text style={caption}>
            {query
              ? "No matching meetings"
              : "Your saved meetings will appear here."}
          </Text>
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            disabled={!onOpen}
            onPress={() => {
              haptic();
              onOpen?.(item);
            }}
            style={({ pressed }) => ({
              paddingVertical: spacing[4],
              gap: spacing[2],
              backgroundColor: pressed
                ? palette.interactive.activeRowBg
                : palette.canvas,
              borderBottomWidth: 1,
              borderColor: palette.border,
            })}
          >
            <Text style={body}>{item.title}</Text>
            <Text style={[caption, { fontVariant: theme.timer.fontVariant }]}>
              {formatOffset(item.offsetMs ?? 0)} /{" "}
              {formatOffset(item.durationMs)}
            </Text>
            <Policies theme={theme} meeting={item} />
          </Pressable>
        )}
      />
    </View>
  );
}

type PairingProps = Screen & {
  state: MobileHubPairingState;
  code: string;
  onChange: (value: string) => void;
  onScan: (() => void) | undefined;
  onSubmit: () => void;
  onCancel: () => void;
  preview: boolean;
  busy: boolean;
};

export function PairingScreen({
  theme,
  state,
  code,
  onChange,
  onScan,
  onSubmit,
  onCancel,
  haptic,
  preview,
  busy,
}: PairingProps) {
  const { spacing, radii, palette, body, caption, title } = theme;
  function button(label: string, press: () => void, disabled = false) {
    return (
      <Pressable
        accessibilityRole="button"
        disabled={busy || disabled}
        onPress={() => {
          haptic();
          press();
        }}
        style={({ pressed }) => ({
          minHeight: spacing[12],
          justifyContent: "center",
          alignItems: "center",
          borderRadius: radii.lg,
          opacity: pressed ? 0.8 : 1,
          backgroundColor:
            disabled || busy ? palette.elevated : palette.interactive.primaryBg,
        })}
      >
        <Text
          style={[
            body,
            {
              color:
                disabled || busy
                  ? palette.textMuted
                  : palette.interactive.primaryFg,
            },
          ]}
        >
          {label}
        </Text>
      </Pressable>
    );
  }
  function content() {
    switch (state.kind) {
      case "Paired":
        return (
          <Text style={body}>
            {preview ? "Pairing preview for " : "Paired with "}
            {state.hubUrl}
          </Text>
        );
      case "Confirming":
        return (
          <>
            <Text style={body}>{state.invitation.hubUrl}</Text>
            <Text style={caption}>
              Check this public key against the key on your Hub.
            </Text>
            <Text
              selectable
              style={[body, { fontFamily: theme.timer.fontFamily }]}
            >
              {state.invitation.hubPublicKeyHex}
            </Text>
            {button("Confirm Hub", onSubmit)}
            {button("Cancel", onCancel)}
          </>
        );
      case "Scanning":
        return <Text style={body}>Reading invitation…</Text>;
      case "PairingError":
      case "Unpaired":
        return (
          <>
            <Text style={body}>
              Enter the short code from your Vault Hub or paste its QR
              invitation.
            </Text>
            {onScan && button("Scan QR code", onScan)}
            <TextInput
              accessibilityLabel="Hub invitation"
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              placeholder="Pairing code"
              placeholderTextColor={palette.textMuted}
              value={code}
              onChangeText={onChange}
              style={[
                body,
                {
                  padding: spacing[3],
                  backgroundColor: palette.elevated,
                  borderRadius: radii.lg,
                },
              ]}
            />
            {state.kind === "PairingError" && (
              <Text
                accessibilityRole="alert"
                style={[body, { color: palette.accentText.recording }]}
              >
                {state.reason}
              </Text>
            )}
            {button("Review invitation", onSubmit, !code.trim())}
          </>
        );
      default: {
        const unhandled: never = state;
        return unhandled;
      }
    }
  }
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: spacing[5], gap: spacing[4] }}
    >
      <Text style={title}>Pair a Hub</Text>
      {content()}
    </ScrollView>
  );
}

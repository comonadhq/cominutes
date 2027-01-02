import { useState } from "react";
import { AGENT_RISK_ATTR } from "../agent/index";
import { readInputValue } from "../dom-guards";
import {
  Button,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "../primitives/index";
import { DesignTokens, resolvePalette, type ColorMode } from "../tokens/index";

export type SpeakerCandidate = {
  readonly personId: string;
  readonly displayName: string;
  readonly confidence?: number;
};

export type SpeakerChipPopoverProps = {
  readonly speakerId?: string;
  readonly speakerLabel: string;
  readonly candidates?: readonly SpeakerCandidate[];
  readonly onConfirmSpeaker: (displayName: string, personId?: string) => void;
  readonly mode?: ColorMode;
};

export function SpeakerChipPopover({
  speakerId,
  speakerLabel,
  candidates = [],
  onConfirmSpeaker,
  mode = "dark",
}: SpeakerChipPopoverProps) {
  const palette = resolvePalette(mode);
  const identityKey = `${speakerId ?? ""}::${speakerLabel}`;
  const [trackedIdentity, setTrackedIdentity] = useState(identityKey);
  const [customName, setCustomName] = useState(speakerLabel);

  if (trackedIdentity !== identityKey) {
    setTrackedIdentity(identityKey);
    setCustomName(speakerLabel);
  }

  return (
    <div
      data-component="speaker-chip-popover"
      data-theme={mode}
      style={{ fontFamily: DesignTokens.typography.fontFamily.sans }}
      className="inline-block"
    >
      <Popover
        onOpenChange={() => {
          setCustomName(speakerLabel);
        }}
      >
        <PopoverTrigger
          aria-label={`Identify speaker ${speakerLabel}`}
          {...{ [AGENT_RISK_ATTR]: "safe" }}
          style={{
            backgroundColor: palette.elevated,
            border: `1px solid ${palette.border}`,
            color: palette.textPrimary,
          }}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
        >
          <span>{speakerLabel}</span>
        </PopoverTrigger>

        <PopoverContent
          inline
          style={{
            backgroundColor: palette.elevated,
            border: `1px solid ${palette.borderStrong}`,
            borderRadius: `${DesignTokens.radii.md}px`,
            color: palette.textPrimary,
          }}
          className="mt-1.5 w-72 p-3 shadow-xl"
        >
          <PopoverTitle className="text-xs font-semibold">
            Confirm Speaker
          </PopoverTitle>
          <PopoverDescription
            style={{ color: palette.textMuted }}
            className="mt-0.5 text-[11px]"
          >
            Voiceprints remain strictly local on your devices.
          </PopoverDescription>

          {candidates.length > 0 && (
            <div className="mt-2.5 flex flex-col gap-1">
              {candidates.map((candidate) => (
                <Button
                  key={candidate.personId}
                  onClick={() =>
                    onConfirmSpeaker(candidate.displayName, candidate.personId)
                  }
                  style={{
                    backgroundColor: palette.surface,
                    border: `1px solid ${palette.border}`,
                    color: palette.textPrimary,
                  }}
                  className="flex items-center justify-between rounded px-2 py-1.5 text-left text-xs"
                >
                  <span>{candidate.displayName}</span>
                  {candidate.confidence !== undefined && (
                    <span
                      style={{
                        color: palette.textMuted,
                        fontFamily: DesignTokens.typography.fontFamily.mono,
                        fontVariantNumeric:
                          DesignTokens.typography.fontVariantNumeric.tabular,
                      }}
                      className="text-[11px]"
                    >
                      {Math.round(candidate.confidence * 100)}%
                    </span>
                  )}
                </Button>
              ))}
            </div>
          )}

          <div className="mt-2.5 flex items-center gap-1.5">
            <input
              aria-label="Speaker display name"
              value={customName}
              onChange={(event) =>
                setCustomName(readInputValue(event.currentTarget))
              }
              style={{
                backgroundColor: palette.canvas,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
                color: palette.textPrimary,
              }}
              className="flex-1 px-2 py-1 text-xs outline-none"
            />
            <PopoverClose
              onClick={() => {
                const trimmed = customName.trim();
                if (trimmed.length > 0) {
                  onConfirmSpeaker(trimmed);
                }
              }}
              style={{
                backgroundColor: palette.interactive.primaryBg,
                color: palette.interactive.primaryFg,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="px-2.5 py-1 text-xs font-medium"
            >
              Save
            </PopoverClose>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WireSearchHit } from "@cominutes/contracts";
import {
  AGENT_COMMAND_ID_ATTR,
  AGENT_RISK_ATTR,
  agentConfirmProps,
  type CommandRisk,
} from "../agent/index";
import {
  focusElement,
  readActiveElement,
  type FocusableElement,
} from "../dom-guards";
import { formatAudioOffsetMs } from "../format";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemText,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  CommandStatus,
  useShortcut,
  type CommandActionDetails,
} from "../primitives/index";
import { DesignTokens, resolvePalette, type ColorMode } from "../tokens/index";

export type { CommandRisk };

export type CommandPaletteEntry = {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly risk: CommandRisk;
  readonly keywords?: readonly string[];
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly confirmMessage?: string;
};

export type CommandInvocationDetails = {
  readonly source: string;
};

export type CommandPaletteProps = {
  readonly open?: boolean;
  readonly defaultOpen?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly commands: readonly CommandPaletteEntry[];
  readonly searchHits?: readonly WireSearchHit[];
  readonly query?: string;
  readonly onQueryChange?: (query: string) => void;
  readonly onSelectCommand: (
    commandId: string,
    details: CommandInvocationDetails,
  ) => void;
  readonly onSelectSearchHit?: (hit: WireSearchHit) => void;
  readonly placeholder?: string;
  readonly statusText?: string;
  readonly inline?: boolean;
  readonly mode?: ColorMode;
};

const HIT_VALUE_PREFIX = "hit:";

export function encodeSearchHitValue(hit: WireSearchHit): string {
  return `${HIT_VALUE_PREFIX}${hit.recordingId}:${hit.segmentId}`;
}

function confirmPropsForEntry(entry: CommandPaletteEntry): {
  readonly "data-agent-confirm"?: string;
} {
  switch (entry.risk) {
    case "safe":
      return entry.confirmMessage !== undefined
        ? agentConfirmProps(entry.confirmMessage)
        : {};
    case "policy-lowering":
      return agentConfirmProps(
        entry.confirmMessage ??
          `Confirm policy-lowering command: ${entry.label}`,
      );
    case "destructive":
      return agentConfirmProps(
        entry.confirmMessage ?? `Confirm destructive command: ${entry.label}`,
      );
    default: {
      const exhaustive: never = entry.risk;
      return exhaustive;
    }
  }
}

export function CommandPalette({
  open,
  defaultOpen = false,
  onOpenChange,
  commands,
  searchHits = [],
  query,
  onQueryChange,
  onSelectCommand,
  onSelectSearchHit,
  placeholder = "Search transcripts or run a command...",
  statusText,
  inline = false,
  mode = "dark",
}: CommandPaletteProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const [uncontrolledQuery, setUncontrolledQuery] = useState("");
  const isOpen = open ?? uncontrolledOpen;
  const currentQuery = query ?? uncontrolledQuery;
  const palette = resolvePalette(mode);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<FocusableElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (inline) return;
    if (isOpen && !wasOpenRef.current) {
      previousFocusRef.current = readActiveElement();
      focusElement(inputRef.current);
    } else if (!isOpen && wasOpenRef.current) {
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      focusElement(previous);
    }
    wasOpenRef.current = isOpen;
  }, [inline, isOpen]);

  const setOpen = useCallback(
    (next: boolean) => {
      if (open === undefined) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [open, onOpenChange],
  );

  useShortcut(
    "mod+k",
    (event) => {
      event.preventDefault();
      setOpen(!isOpen);
    },
    { when: () => !inline },
  );

  const groupedCommands = useMemo(() => {
    const groups = new Map<string, CommandPaletteEntry[]>();
    for (const entry of commands) {
      const existing = groups.get(entry.group);
      if (existing === undefined) {
        groups.set(entry.group, [entry]);
      } else {
        existing.push(entry);
      }
    }
    return [...groups.entries()];
  }, [commands]);

  const hitByValue = useMemo(() => {
    const map = new Map<string, WireSearchHit>();
    for (const hit of searchHits) {
      map.set(encodeSearchHitValue(hit), hit);
    }
    return map;
  }, [searchHits]);

  const initialHighlightValue = useMemo(() => {
    const firstHit = searchHits[0];
    if (firstHit !== undefined) {
      return encodeSearchHitValue(firstHit);
    }
    const firstCommand = commands.find((entry) => entry.disabled !== true);
    return firstCommand?.id ?? null;
  }, [commands, searchHits]);

  const handleAction = useCallback(
    (value: string, details: CommandActionDetails) => {
      const matchedHit = hitByValue.get(value);
      if (matchedHit !== undefined) {
        onSelectSearchHit?.(matchedHit);
        if (!inline) setOpen(false);
        return;
      }
      onSelectCommand(value, details);
      if (!inline) setOpen(false);
    },
    [hitByValue, inline, onSelectCommand, onSelectSearchHit, setOpen],
  );

  const handleQueryChange = useCallback(
    (next: string) => {
      if (query === undefined) {
        setUncontrolledQuery(next);
      }
      onQueryChange?.(next);
    },
    [query, onQueryChange],
  );

  if (!inline && !isOpen) {
    return null;
  }

  return (
    <div
      data-component="command-palette"
      data-theme={mode}
      role={inline ? "region" : "dialog"}
      aria-label="Command and search palette"
      onKeyDown={(event) => {
        if (!inline && event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
        }
      }}
      style={{
        backgroundColor: palette.elevated,
        border: `1px solid ${palette.borderStrong}`,
        borderRadius: `${DesignTokens.radii.lg}px`,
        color: palette.textPrimary,
        fontFamily: DesignTokens.typography.fontFamily.sans,
      }}
      className="w-full max-w-xl overflow-hidden shadow-2xl"
    >
      <Command
        aria-label="Command palette"
        defaultValue={initialHighlightValue}
        query={currentQuery}
        onQueryChange={handleQueryChange}
        onAction={handleAction}
        filter={searchHits.length > 0 ? false : "fuzzy"}
        autoHighlight
        loop
      >
        <div
          style={{ borderBottom: `1px solid ${palette.border}` }}
          className="flex items-center gap-2 px-3 py-2.5"
        >
          <CommandInput
            ref={inputRef}
            aria-label="Search commands and transcripts"
            placeholder={placeholder}
            {...{ [AGENT_RISK_ATTR]: "safe" }}
            style={{
              backgroundColor: "transparent",
              color: palette.textPrimary,
            }}
            className="w-full text-sm outline-none placeholder:text-zinc-500"
          />
          <kbd
            style={{
              border: `1px solid ${palette.border}`,
              color: palette.textMuted,
              fontFamily: DesignTokens.typography.fontFamily.mono,
            }}
            className="rounded px-1.5 py-0.5 text-[11px]"
          >
            ⌘K
          </kbd>
        </div>

        <CommandList className="max-h-96 overflow-y-auto p-1.5">
          {searchHits.length > 0 && (
            <CommandGroup>
              <CommandGroupLabel
                style={{ color: palette.textMuted }}
                className="px-2 py-1 text-[11px] font-medium uppercase tracking-wider"
              >
                Transcript Matches
              </CommandGroupLabel>
              {searchHits.map((hit) => {
                const hitValue = encodeSearchHitValue(hit);
                return (
                  <CommandItem
                    key={hitValue}
                    value={hitValue}
                    label={`${hit.recordingId} ${hit.snippet}`}
                    {...{
                      [AGENT_COMMAND_ID_ATTR]: hitValue,
                      [AGENT_RISK_ATTR]: "safe",
                    }}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-2 text-sm data-[highlighted]:bg-white/5"
                  >
                    <div className="min-w-0 flex-1">
                      <CommandItemText className="block truncate">
                        {hit.snippet}
                      </CommandItemText>
                      <span
                        style={{ color: palette.textMuted }}
                        className="text-xs"
                      >
                        {hit.recordingId} · {hit.trackRole}
                      </span>
                    </div>
                    <span
                      style={{
                        color: palette.accentText.citation,
                        fontFamily: DesignTokens.typography.fontFamily.mono,
                        fontVariantNumeric:
                          DesignTokens.typography.fontVariantNumeric.tabular,
                      }}
                      className="shrink-0 text-xs"
                    >
                      {formatAudioOffsetMs(hit.startMs)}
                    </span>
                  </CommandItem>
                );
              })}
              {groupedCommands.length > 0 && (
                <CommandSeparator
                  style={{ backgroundColor: palette.border }}
                  className="my-1.5 h-px"
                />
              )}
            </CommandGroup>
          )}

          {groupedCommands.map(([groupName, entries], groupIndex) => (
            <CommandGroup key={groupName}>
              {groupIndex > 0 && (
                <CommandSeparator
                  style={{ backgroundColor: palette.border }}
                  className="my-1.5 h-px"
                />
              )}
              <CommandGroupLabel
                style={{ color: palette.textMuted }}
                className="px-2 py-1 text-[11px] font-medium uppercase tracking-wider"
              >
                {groupName}
              </CommandGroupLabel>
              {entries.map((entry) => {
                const confirmAttrs = confirmPropsForEntry(entry);
                return (
                  <CommandItem
                    key={entry.id}
                    value={entry.id}
                    label={entry.label}
                    {...(entry.keywords !== undefined
                      ? { keywords: [...entry.keywords] }
                      : {})}
                    {...(entry.disabled !== undefined
                      ? { disabled: entry.disabled }
                      : {})}
                    {...(entry.shortcut !== undefined
                      ? { shortcut: entry.shortcut }
                      : {})}
                    {...{
                      [AGENT_COMMAND_ID_ATTR]: entry.id,
                      [AGENT_RISK_ATTR]: entry.risk,
                    }}
                    {...confirmAttrs}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-sm data-[disabled]:opacity-40 data-[highlighted]:bg-white/5"
                  >
                    <CommandItemText>{entry.label}</CommandItemText>
                    {entry.shortcut !== undefined && (
                      <CommandShortcut
                        style={{
                          color: palette.textMuted,
                          fontFamily: DesignTokens.typography.fontFamily.mono,
                        }}
                        className="text-[11px]"
                      />
                    )}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          ))}
        </CommandList>

        <CommandEmpty
          style={{ color: palette.textMuted }}
          className="px-4 py-6 text-center text-sm"
        >
          No matching transcripts or commands.
        </CommandEmpty>

        {statusText !== undefined && (
          <CommandStatus
            style={{
              borderTop: `1px solid ${palette.border}`,
              color: palette.textMuted,
            }}
            className="px-3 py-1.5 text-xs"
          >
            {statusText}
          </CommandStatus>
        )}
      </Command>
    </div>
  );
}

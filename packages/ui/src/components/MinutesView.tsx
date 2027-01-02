import { useState } from "react";
import { AGENT_RISK_ATTR } from "../agent/index";
import { readInputChecked, readInputValue } from "../dom-guards";
import { formatAudioOffsetMs } from "../format";
import {
  Button,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
} from "../primitives/index";
import { DesignTokens, resolvePalette, type ColorMode } from "../tokens/index";

export type MinutesCitation = {
  readonly segmentId: string;
  readonly startMs: number;
  readonly label?: string;
};

export type MinutesDecision = {
  readonly id: string;
  readonly text: string;
  readonly citations: readonly MinutesCitation[];
};

export type MinutesActionItem = {
  readonly id: string;
  readonly text: string;
  readonly owner?: string;
  readonly completed: boolean;
  readonly citations: readonly MinutesCitation[];
};

export type MinutesTopic = {
  readonly id: string;
  readonly heading: string;
  readonly summary: string;
  readonly citations: readonly MinutesCitation[];
};

export type MinutesDocument = {
  readonly title: string;
  readonly summary: string;
  readonly decisions: readonly MinutesDecision[];
  readonly actionItems: readonly MinutesActionItem[];
  readonly topics: readonly MinutesTopic[];
};

export type MinutesViewProps = {
  readonly minutes: MinutesDocument;
  readonly scratchpad: string;
  readonly onScratchpadChange?: (value: string) => void;
  readonly onSeek: (offsetMs: number, segmentId: string) => void;
  readonly onToggleActionItem?: (
    actionItemId: string,
    completed: boolean,
  ) => void;
  readonly layout?: "split" | "tabs";
  readonly mode?: ColorMode;
};

function CitationChips({
  citations,
  citationTextColor,
  onSeek,
}: {
  readonly citations: readonly MinutesCitation[];
  readonly citationTextColor: string;
  readonly onSeek: (offsetMs: number, segmentId: string) => void;
}) {
  if (citations.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {citations.map((citation) => (
        <Button
          key={`${citation.segmentId}-${citation.startMs}`}
          aria-label={`Jump to ${formatAudioOffsetMs(citation.startMs)}`}
          {...{ [AGENT_RISK_ATTR]: "safe" }}
          onClick={() => onSeek(citation.startMs, citation.segmentId)}
          style={{
            backgroundColor: "rgba(99,102,241,0.14)",
            color: citationTextColor,
            fontFamily: DesignTokens.typography.fontFamily.mono,
            fontVariantNumeric:
              DesignTokens.typography.fontVariantNumeric.tabular,
          }}
          className="rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-indigo-500/25"
        >
          {citation.label ?? formatAudioOffsetMs(citation.startMs)}
        </Button>
      ))}
    </span>
  );
}

export function MinutesView({
  minutes,
  scratchpad,
  onScratchpadChange,
  onSeek,
  onToggleActionItem,
  layout = "split",
  mode = "dark",
}: MinutesViewProps) {
  const palette = resolvePalette(mode);
  const [activeTab, setActiveTab] = useState<"minutes" | "scratchpad">(
    "minutes",
  );

  const minutesBody = (
    <div className="flex flex-col gap-5 p-4">
      <header>
        <h2 className="text-lg font-semibold tracking-tight">
          {minutes.title}
        </h2>
        <p
          style={{ color: palette.textSecondary }}
          className="mt-1.5 text-sm leading-relaxed"
        >
          {minutes.summary}
        </p>
      </header>

      {minutes.decisions.length > 0 && (
        <section aria-label="Decisions">
          <h3
            style={{ color: palette.textMuted }}
            className="mb-2 text-xs font-medium uppercase tracking-wider"
          >
            Decisions
          </h3>
          <ul className="flex flex-col gap-2">
            {minutes.decisions.map((decision) => (
              <li
                key={decision.id}
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.border}`,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="flex items-start justify-between gap-3 px-3 py-2 text-sm"
              >
                <span>{decision.text}</span>
                <CitationChips
                  citations={decision.citations}
                  citationTextColor={palette.accentText.citation}
                  onSeek={onSeek}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      {minutes.actionItems.length > 0 && (
        <section aria-label="Action items">
          <h3
            style={{ color: palette.textMuted }}
            className="mb-2 text-xs font-medium uppercase tracking-wider"
          >
            Action Items
          </h3>
          <ul className="flex flex-col gap-2">
            {minutes.actionItems.map((item) => (
              <li
                key={item.id}
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.border}`,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="flex items-start justify-between gap-3 px-3 py-2 text-sm"
              >
                <label className="flex flex-1 cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    checked={item.completed}
                    onChange={(event) =>
                      onToggleActionItem?.(
                        item.id,
                        readInputChecked(event.currentTarget),
                      )
                    }
                    className="mt-1"
                  />
                  <span
                    className={item.completed ? "line-through opacity-60" : ""}
                  >
                    {item.text}
                    {item.owner !== undefined && (
                      <span
                        style={{ color: palette.textMuted }}
                        className="ml-2 text-xs"
                      >
                        — {item.owner}
                      </span>
                    )}
                  </span>
                </label>
                <CitationChips
                  citations={item.citations}
                  citationTextColor={palette.accentText.citation}
                  onSeek={onSeek}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      {minutes.topics.length > 0 && (
        <section aria-label="Topics">
          <h3
            style={{ color: palette.textMuted }}
            className="mb-2 text-xs font-medium uppercase tracking-wider"
          >
            Topics
          </h3>
          <div className="flex flex-col gap-3">
            {minutes.topics.map((topic) => (
              <article
                key={topic.id}
                style={{
                  borderLeft: `2px solid ${palette.borderStrong}`,
                }}
                className="pl-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-sm font-medium">{topic.heading}</h4>
                  <CitationChips
                    citations={topic.citations}
                    citationTextColor={palette.accentText.citation}
                    onSeek={onSeek}
                  />
                </div>
                <p
                  style={{ color: palette.textSecondary }}
                  className="mt-1 text-sm leading-relaxed"
                >
                  {topic.summary}
                </p>
              </article>
            ))}
          </div>
        </section>
      )}
    </div>
  );

  const scratchpadBody = (
    <div className="flex h-full flex-col p-4">
      <div className="mb-2 flex items-center justify-between">
        <span
          style={{ color: palette.textMuted }}
          className="text-xs font-medium uppercase tracking-wider"
        >
          Owner Scratchpad
        </span>
        <span style={{ color: palette.textMuted }} className="text-[11px]">
          Local notes
        </span>
      </div>
      <textarea
        aria-label="Owner scratchpad"
        value={scratchpad}
        onChange={(event) =>
          onScratchpadChange?.(readInputValue(event.currentTarget))
        }
        placeholder="Jot notes during the meeting. Minutes merge your cues with the transcript..."
        style={{
          backgroundColor: palette.canvas,
          border: `1px solid ${palette.border}`,
          borderRadius: `${DesignTokens.radii.sm}px`,
          color: palette.textPrimary,
          fontFamily: DesignTokens.typography.fontFamily.sans,
        }}
        className="min-h-60 w-full flex-1 resize-y p-3 text-sm leading-relaxed outline-none focus:border-indigo-500"
      />
    </div>
  );

  return (
    <div
      data-component="minutes-view"
      data-theme={mode}
      style={{
        backgroundColor: palette.surface,
        border: `1px solid ${palette.border}`,
        borderRadius: `${DesignTokens.radii.md}px`,
        color: palette.textPrimary,
        fontFamily: DesignTokens.typography.fontFamily.sans,
      }}
      className="overflow-hidden"
    >
      {layout === "split" ? (
        <div className="grid grid-cols-1 md:grid-cols-2">
          <div style={{ borderRight: `1px solid ${palette.border}` }}>
            {minutesBody}
          </div>
          <div>{scratchpadBody}</div>
        </div>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={(next) => {
            if (next === "minutes" || next === "scratchpad") {
              setActiveTab(next);
            }
          }}
        >
          <TabsList
            style={{ borderBottom: `1px solid ${palette.border}` }}
            className="flex gap-1 px-3 pt-2"
          >
            <TabsTab
              value="minutes"
              className="rounded-t px-3 py-1.5 text-xs font-medium data-[selected]:border-b-2 data-[selected]:border-indigo-500"
            >
              Minutes
            </TabsTab>
            <TabsTab
              value="scratchpad"
              className="rounded-t px-3 py-1.5 text-xs font-medium data-[selected]:border-b-2 data-[selected]:border-indigo-500"
            >
              Scratchpad
            </TabsTab>
          </TabsList>
          <TabsPanel value="minutes">{minutesBody}</TabsPanel>
          <TabsPanel value="scratchpad">{scratchpadBody}</TabsPanel>
        </Tabs>
      )}
    </div>
  );
}

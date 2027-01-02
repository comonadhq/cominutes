import { CoMinutesWordmark, formatAudioOffsetMs as clock } from "@cominutes/ui";
import {
  memo,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { Icon } from "./Icon";
import { duration, position, search, turns, type Posting } from "./meeting";

function usePlayback() {
  const [seconds, setTime] = useState(5);
  const [from, start] = useState<{ offset: number } | null>(null);
  useEffect(() => {
    window.speechSynthesis?.getVoices();
  }, []);
  const [silent, setSilent] = useState(false);
  function play(at: number) {
    const offset = at >= duration ? 0 : at;
    setTime(offset);
    start({ offset });
  }
  useEffect(() => {
    if (from === null) return;
    const engine = window.speechSynthesis;
    const voices = () =>
      engine
        ?.getVoices()
        .filter((v) => v.localService && v.lang.startsWith("en")) ?? [];
    let current: SpeechSynthesisUtterance | undefined;
    let timer: number | undefined;
    let watchdog: number | undefined;
    let stopped = false;
    function next(offset: number) {
      if (stopped) return;
      if (offset >= duration) {
        setTime(duration);
        start(null);
        return;
      }
      const { line, end, words, offsets, index } = position(offset);
      const preferred = line.speaker === "You" ? "Daniel" : "Samantha";
      const local = voices();
      const voice =
        local.find((v) => v.name === preferred) ??
        local.find((v) => v.default) ??
        local[0];
      let progress = offset;
      function captions() {
        current = undefined;
        setSilent(true);
        const at = window.performance.now();
        timer = window.setInterval(() => {
          const t = progress + (window.performance.now() - at) / 1000;
          if (t >= duration) {
            window.clearInterval(timer);
            next(duration);
          } else setTime(t);
        }, 50);
      }
      if (!voice) {
        captions();
        return;
      }
      setSilent(false);
      const text = words.slice(index).join(" ");
      const utterance = new window.SpeechSynthesisUtterance(text);
      current = utterance;
      utterance.voice = voice;
      const started = window.performance.now();
      const expectedMs = (end - offset) * 1000;
      const minimumMs = Math.min(250, expectedMs);
      const maximumMs = Math.max(2000, expectedMs * 2);
      utterance.onboundary = (e) => {
        if (
          stopped ||
          current !== utterance ||
          window.performance.now() - started < minimumMs
        )
          return;
        const word = index + text.slice(0, e.charIndex).split(" ").length - 1;
        const at = offsets[word];
        if (at !== undefined && at > progress) {
          progress = at;
          setTime(at);
        }
      };
      utterance.onend = () => {
        if (stopped || current !== utterance) return;
        window.clearTimeout(watchdog);
        const elapsedMs = window.performance.now() - started;
        if (
          elapsedMs < minimumMs ||
          (progress === offset && elapsedMs < expectedMs / 4)
        ) {
          captions();
          return;
        }
        setTime(end);
        next(end);
      };
      utterance.onerror = () => {
        if (stopped || current !== utterance) return;
        window.clearTimeout(watchdog);
        captions();
      };
      watchdog = window.setTimeout(() => {
        if (stopped || current !== utterance) return;
        captions();
        engine.cancel();
      }, maximumMs);
      engine.speak(utterance);
    }
    const begin = () => {
      engine?.removeEventListener("voiceschanged", begin);
      window.clearTimeout(wait);
      next(from.offset);
    };
    let wait: number | undefined;
    if (engine && !engine.getVoices().length) {
      engine.addEventListener("voiceschanged", begin);
      wait = window.setTimeout(begin, 1000);
    } else begin();
    return () => {
      stopped = true;
      window.clearTimeout(watchdog);
      window.clearTimeout(wait);
      engine?.removeEventListener("voiceschanged", begin);
      window.clearInterval(timer);
      if (current) engine.cancel();
    };
  }, [from]);
  return {
    seconds,
    playing: from !== null,
    silent,
    play,
    pause: () => start(null),
    seek: (t: number) => {
      setTime(t);
      if (from !== null) start({ offset: t });
    },
  };
}

const Signal = memo(function Signal({ mic }: { mic: boolean }) {
  return (
    <svg viewBox="0 0 960 34" preserveAspectRatio="none" aria-hidden="true">
      {Array.from({ length: 320 }, (_, i) => {
        const loud = (Math.floor(i / 80) % 2 === 0) === mic;
        const scale =
          Math.abs(Math.sin(i * 78.233 + Number(mic)) * 438.5453) % 1;
        const h =
          1 +
          scale * (loud ? 15 : 3) * (0.3 + 0.7 * Math.abs(Math.sin(i * 0.114)));
        return (
          <path
            key={i}
            d={`M${i * 3 + 1} ${(17 - h).toFixed(1)}v${(h * 2).toFixed(1)}`}
            strokeWidth="1.9"
            strokeLinecap="round"
            stroke="currentColor"
          />
        );
      })}
    </svg>
  );
});

export function Workspace({
  index,
  cloud,
  onToggle,
  ref,
}: {
  ref?: Ref<() => void>;
  index: readonly Posting[];
  cloud: boolean;
  onToggle: () => void;
}) {
  const player = usePlayback();
  const { seconds, playing, play } = player;
  useImperativeHandle(ref, () => () => jump(0));
  const active = position(seconds);
  const input = useRef<HTMLInputElement>(null);
  const [query, filter] = useState("");
  const hits = search(index, query);
  const searching = query.trim().length > 0;
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  function jump(at: number) {
    filter("");
    play(at);
  }
  return (
    <div id="workspace" className="workspace">
      <div className="windowbar flex items-center justify-between">
        <div className="vault-title">
          <CoMinutesWordmark size={18} />
          <span>Local Vault</span>
        </div>
        <label className="search flex items-center gap-2">
          <Icon name="search" size={15} />
          <input
            ref={input}
            type="search"
            aria-label="Search transcript"
            placeholder="Search transcript"
            value={query}
            onChange={(e) => filter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") filter("");
              if (e.key === "Enter" && hits[0] !== undefined) jump(hits[0]);
            }}
          />
          <kbd>⌘ K</kbd>
        </label>
        <button
          className={cloud ? "badge caution" : "badge"}
          title="Toggle Text Inference in this preview"
          onClick={onToggle}
        >
          <span>
            Text inference: <span>{cloud ? "CloudAllowed" : "LocalOnly"}</span>
          </span>
          <Icon name="chevron" size={13} />
        </button>
      </div>
      <div className="deck">
        <div className="flex items-center justify-between gap-3">
          <h3 className="meeting-title">Product sync</h3>
          <span className="meta">Mac Dual-Track · 48 kHz</span>
        </div>
        <div className="player">
          <div className="tracks">
            <span>
              <Icon name="mic" size={15} />
              Local Mic
            </span>
            <span>
              <Icon name="screen" size={15} />
              System Audio
            </span>
          </div>
          <div className="waves">
            <Signal mic />
            <Signal mic={false} />
            <div
              className="future"
              style={{ left: (seconds / duration) * 100 + "%" }}
            />
            <input
              type="range"
              aria-label="Meeting position"
              min="0"
              max={duration}
              step="0.01"
              value={seconds}
              onChange={(e) => player.seek(e.target.valueAsNumber)}
            />
          </div>
        </div>
        <div className="transport">
          <button
            aria-label={playing ? "Pause" : "Play meeting"}
            onClick={() => (playing ? player.pause() : play(seconds))}
          >
            {playing ? "Pause" : "Play"}
          </button>
          <button
            aria-label="Back 5 seconds"
            onClick={() => player.seek(Math.max(0, seconds - 5))}
          >
            −5s
          </button>
          <button
            aria-label="Forward 5 seconds"
            onClick={() => player.seek(Math.min(duration, seconds + 5))}
          >
            +5s
          </button>
          <div>
            <time>{clock(seconds * 1000)}</time> / {clock(duration * 1000)}
          </div>
        </div>
        {playing && player.silent && (
          <small>Playing captions only. Local speech is unavailable.</small>
        )}
      </div>
      <div className="panes">
        <section>
          <h4 className="pane-title">
            <Icon name="wave" />
            Transcript{searching && <small>{hits.length} results</small>}
          </h4>
          {turns
            .filter((line) => !searching || hits.includes(line.start))
            .map((line) => (
              <button
                className="turn"
                aria-current={active.line === line}
                key={line.start}
                onClick={() => jump(line.start)}
              >
                <time>{clock(line.start * 1000)}</time>
                <span>
                  <strong
                    className={line.speaker === "You" ? "owner" : "remote"}
                  >
                    {line.speaker}
                  </strong>
                  <span className="words">
                    {line.text.split(" ").map((word, i) => (
                      <span key={i}>
                        {line === active.line && i === active.index ? (
                          <mark>{word}</mark>
                        ) : (
                          word
                        )}{" "}
                      </span>
                    ))}
                  </span>
                </span>
              </button>
            ))}
          {searching && !hits.length && <p>No matching words. Try “Friday”.</p>}
        </section>
        <section className="minutes">
          <h4 className="pane-title">
            <Icon name="note" />
            Minutes
          </h4>
          {turns.map(({ start, minute }) => {
            if (!minute) return null;
            const label = clock(start * 1000);
            return (
              <div key={start}>
                <h5>{minute.kind}</h5>
                <p>
                  {minute.summary}{" "}
                  <button
                    aria-label={"Play citation at " + label}
                    onClick={() => jump(start)}
                  >
                    <Icon name="play" size={11} />
                    {label}
                  </button>
                </p>
              </div>
            );
          })}
          <label className="scratch">
            Owner scratchpad
            <textarea
              aria-label="Owner scratchpad"
              placeholder="Add a local note…"
              rows={2}
              maxLength={2000}
            />
          </label>
        </section>
      </div>
    </div>
  );
}

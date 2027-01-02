import { expect, test } from "bun:test";
import { act } from "react";
import { Workspace } from "../src/Workspace";
import { button, click, mount, page } from "./dom";

class Utterance {
  onboundary?: (event: { charIndex: number }) => void;
  onend?: () => void;
  onerror?: () => void;
}

async function playCitation() {
  let now = 0;
  const unmount = await mount(
    <Workspace index={[]} cloud={false} onToggle={() => {}} />,
  );
  let id = 0;
  let cancellations = 0;
  const timeouts = new Map<number, { at: number; run: () => void }>();
  const intervals = new Map<number, () => void>();
  const spoken: Utterance[] = [];
  Object.defineProperties(window, {
    performance: { value: { now: () => now } },
    SpeechSynthesisUtterance: { value: Utterance },
    speechSynthesis: {
      value: {
        getVoices: () => [{ localService: true, lang: "en-US" }],
        speak: (utterance: Utterance) => spoken.push(utterance),
        cancel: () => {
          cancellations++;
          spoken.at(-1)?.onerror?.();
        },
        removeEventListener: () => {},
      },
    },
    setTimeout: {
      value: (run: () => void, delay: number) => {
        timeouts.set(++id, { at: now + delay, run });
        return id;
      },
    },
    clearTimeout: { value: (key: number) => timeouts.delete(key) },
    setInterval: {
      value: (run: () => void) => {
        intervals.set(++id, run);
        return id;
      },
    },
    clearInterval: { value: (key: number) => intervals.delete(key) },
  });
  await click("Play citation at 00:10");
  const first = spoken[0];
  if (first === undefined) throw new Error("No speech for the citation");
  return {
    first,
    spoken,
    unmount,
    timers: () => ({ timeouts: timeouts.size, intervals: intervals.size }),
    cancellations: () => cancellations,
    advance(ms: number) {
      now += ms;
      for (const [key, timer] of timeouts) {
        if (timer.at <= now) {
          timeouts.delete(key);
          timer.run();
        }
      }
      for (const tick of intervals.values()) tick();
    },
  };
}

test("a 15 ms speech completion keeps the citation playing at caption speed", async () => {
  const { first, spoken, advance } = await playCitation();
  await act(() => {
    advance(15);
    first.onend?.();
  });
  expect(document.querySelector(".transport time")?.textContent).toBe("00:10");
  expect(page()).toContain("Playing captions only");
  await act(() => advance(500));
  expect(document.querySelector("mark")?.textContent).toBe("send");
  await act(() => advance(5000));
  expect(document.querySelector(".transport time")?.textContent).toBe("00:15");
  expect(spoken).toHaveLength(1);
  await click("Pause");
  await act(() => advance(5000));
  expect(document.querySelector(".transport time")?.textContent).toBe("00:15");
});

test("speech errors resume captions at the last spoken word and ignore late events", async () => {
  const { first, advance, timers } = await playCitation();
  await act(() => {
    advance(1000);
    first.onboundary?.({ charIndex: 10 });
  });
  expect(document.querySelector("mark")?.textContent).toBe("the");
  await act(() => {
    first.onerror?.();
    expect(timers()).toEqual({ timeouts: 0, intervals: 1 });
    advance(500);
  });
  expect(document.querySelector("mark")?.textContent).toBe("final");
  await act(() => first.onend?.());
  expect(document.querySelector("mark")?.textContent).toBe("final");
});

test("normal speech continues into the next turn and pause ignores cancellation errors", async () => {
  const { first, spoken, advance, timers } = await playCitation();
  await act(() => {
    advance(4800);
    first.onend?.();
  });
  expect(spoken).toHaveLength(2);
  expect(document.querySelector("mark")?.textContent).toBe("Great.");
  expect(timers()).toEqual({ timeouts: 1, intervals: 0 });
  await click("Pause");
  await act(() => {
    spoken[1]?.onerror?.();
    advance(2000);
  });
  expect(document.querySelector(".transport time")?.textContent).toBe("00:15");
});

test("a stalled second speaker falls back to captions and finishes playback", async () => {
  const { first, spoken, advance, timers, cancellations } =
    await playCitation();
  await act(() => {
    advance(4800);
    first.onend?.();
  });
  expect(spoken).toHaveLength(2);
  expect(document.querySelector(".transport time")?.textContent).toBe("00:15");
  await act(() => advance(10000));
  expect(page()).toContain("Playing captions only");
  expect(cancellations()).toBe(1);
  expect(timers()).toEqual({ timeouts: 0, intervals: 1 });
  await act(() => {
    spoken[1]?.onend?.();
    advance(1000);
  });
  expect(document.querySelector(".transport time")?.textContent).toBe("00:16");
  await act(() => advance(4000));
  expect(document.querySelector(".transport time")?.textContent).toBe("00:20");
  expect(button("Play meeting").disabled).toBe(false);
  expect(timers()).toEqual({ timeouts: 0, intervals: 0 });
});

test("jump, pause and unmount cancel the previous speech timeout", async () => {
  const { timers, advance, unmount, cancellations } = await playCitation();
  expect(timers()).toEqual({ timeouts: 1, intervals: 0 });
  await act(() => advance(4000));
  await click("Play citation at 00:05");
  expect(timers()).toEqual({ timeouts: 1, intervals: 0 });
  await act(() => advance(6000));
  expect(page()).not.toContain("Playing captions only");
  await click("Pause");
  expect(timers()).toEqual({ timeouts: 0, intervals: 0 });
  await click("Play meeting");
  expect(timers()).toEqual({ timeouts: 1, intervals: 0 });
  await unmount();
  expect(timers()).toEqual({ timeouts: 0, intervals: 0 });
  expect(cancellations()).toBe(3);
});

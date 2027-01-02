import { expect, test } from "bun:test";
import { act } from "react";
import { Workspace } from "../src/Workspace";
import { click, mount, page } from "./dom";

class Utterance {
  onboundary?: (event: { charIndex: number }) => void;
  onend?: () => void;
  onerror?: () => void;
}

async function playCitation() {
  let now = 0;
  await mount(<Workspace index={[]} cloud={false} onToggle={() => {}} />);
  let tick = () => {};
  const spoken: Utterance[] = [];
  Object.defineProperties(window, {
    performance: { value: { now: () => now } },
    SpeechSynthesisUtterance: { value: Utterance },
    speechSynthesis: {
      value: {
        getVoices: () => [{ localService: true, lang: "en-US" }],
        speak: (utterance: Utterance) => spoken.push(utterance),
        cancel: () => {},
        removeEventListener: () => {},
      },
    },
    setInterval: {
      value: (callback: () => void) => {
        tick = callback;
        return 1;
      },
    },
    clearInterval: {
      value: () => {
        tick = () => {};
      },
    },
  });
  await click("Play citation at 00:10");
  const first = spoken[0];
  if (first === undefined) throw new Error("No speech for the citation");
  return {
    first,
    spoken,
    advance(ms: number) {
      now += ms;
      tick();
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
  const { first, advance } = await playCitation();
  await act(() => {
    advance(1000);
    first.onboundary?.({ charIndex: 10 });
  });
  expect(document.querySelector("mark")?.textContent).toBe("the");
  await act(() => {
    first.onerror?.();
    advance(500);
  });
  expect(document.querySelector("mark")?.textContent).toBe("final");
  await act(() => first.onend?.());
  expect(document.querySelector("mark")?.textContent).toBe("final");
});

test("normal speech continues into the next turn and pause ignores cancellation errors", async () => {
  const { first, spoken, advance } = await playCitation();
  await act(() => {
    advance(4800);
    first.onend?.();
  });
  expect(spoken).toHaveLength(2);
  expect(document.querySelector("mark")?.textContent).toBe("Great.");
  await click("Pause");
  await act(() => {
    spoken[1]?.onerror?.();
    advance(2000);
  });
  expect(document.querySelector(".transport time")?.textContent).toBe("00:15");
});

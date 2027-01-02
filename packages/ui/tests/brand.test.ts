import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import {
  CoMinutesLogo,
  CoMinutesTrayIcon,
  CoMinutesWordmark,
  DITTO_APP_ICON_COLORS,
  DITTO_MARK_PATHS,
  DITTO_VIEW_BOX,
} from "../src/brand/index";
import {
  DITTO_MARK_PATHS as TOKEN_DITTO_PATHS,
  DITTO_VIEW_BOX as TOKEN_DITTO_VIEW_BOX,
} from "../src/tokens/index";
import { withDomEnv } from "./dom-env";

const EXPECTED_PATH_0 =
  "M8 32 A20 20 0 0 1 28 12 V32 A20 20 0 0 1 8 52 V44 L20 32Z";
const EXPECTED_PATH_1 =
  "M36 32 A20 20 0 0 1 56 12 V32 A20 20 0 0 1 36 52 V44 L48 32Z";

const EXPECTED_BRAND_SVGS = [
  "app-icon.svg",
  "ditto-mark-current.svg",
  "ditto-mark-dark.svg",
  "ditto-mark-light.svg",
  "favicon.svg",
  "tray-recording.svg",
  "tray-template.svg",
  "wordmark-dark.svg",
  "wordmark-light.svg",
] as const;

describe("CoMinutes canonical Ditto brand kit [control:brand-ditto-svg]", () => {
  test("exports identical canonical Ditto path data and viewBox from both tokens and brand seams", () => {
    expect(DITTO_VIEW_BOX).toBe("0 0 64 64");
    expect(TOKEN_DITTO_VIEW_BOX).toBe("0 0 64 64");
    expect(DITTO_MARK_PATHS).toEqual([EXPECTED_PATH_0, EXPECTED_PATH_1]);
    expect(TOKEN_DITTO_PATHS).toEqual([EXPECTED_PATH_0, EXPECTED_PATH_1]);
    expect(DITTO_APP_ICON_COLORS.obsidianTop).toBe("#1E1E22");
    expect(DITTO_APP_ICON_COLORS.obsidianBottom).toBe("#09090B");
    expect(DITTO_APP_ICON_COLORS.recordingDot).toBe("#EF4444");
  });

  test("renders CoMinutesLogo mark and app-icon variants across dark, light and current themes", async () => {
    await withDomEnv(async (dom) => {
      await dom.render(
        createElement(
          "div",
          null,
          createElement(CoMinutesLogo, {
            size: 28,
            variant: "mark",
            theme: "current",
          }),
          createElement(CoMinutesLogo, {
            size: 32,
            variant: "mark",
            theme: "dark",
          }),
          createElement(CoMinutesLogo, {
            size: 32,
            variant: "mark",
            theme: "light",
          }),
          createElement(CoMinutesLogo, {
            size: 64,
            variant: "app-icon",
            theme: "dark",
          }),
        ),
      );

      const logos = dom.container.querySelectorAll(
        '[data-component="cominutes-logo"]',
      );
      expect(logos.length).toBe(4);
      expect(logos[0]?.getAttribute("fill")).toBe("currentColor");
      expect(logos[1]?.getAttribute("fill")).toBe("#FAFAFA");
      expect(logos[2]?.getAttribute("fill")).toBe("#09090B");

      const appIcon = logos[3];
      expect(appIcon?.getAttribute("data-variant")).toBe("app-icon");
      const stops = appIcon?.querySelectorAll("stop");
      expect(stops?.length).toBe(2);
      expect(stops?.[0]?.getAttribute("stop-color")).toBe("#1E1E22");
      expect(stops?.[1]?.getAttribute("stop-color")).toBe("#09090B");

      const paths = appIcon?.querySelectorAll("path");
      expect(paths?.length).toBe(2);
      expect(paths?.[0]?.getAttribute("d")).toBe(EXPECTED_PATH_0);
      expect(paths?.[1]?.getAttribute("d")).toBe(EXPECTED_PATH_1);
    });
  });

  test("renders CoMinutesWordmark in dark, light and current themes", async () => {
    await withDomEnv(async (dom) => {
      await dom.render(
        createElement(
          "div",
          null,
          createElement(CoMinutesWordmark, { size: 24, theme: "dark" }),
          createElement(CoMinutesWordmark, { size: 24, theme: "light" }),
          createElement(CoMinutesWordmark, { size: 24, theme: "current" }),
        ),
      );

      const wordmarks = dom.container.querySelectorAll(
        '[data-component="cominutes-wordmark"]',
      );
      expect(wordmarks.length).toBe(3);
      expect(wordmarks[0]?.textContent).toBe("CoMinutes");
      expect(wordmarks[0]?.getAttribute("data-theme")).toBe("dark");
      expect(wordmarks[1]?.getAttribute("data-theme")).toBe("light");
      expect(wordmarks[2]?.getAttribute("data-theme")).toBe("current");
    });
  });

  test("CoMinutesTrayIcon toggles #EF4444 recording indicator dot", async () => {
    await withDomEnv(async (dom) => {
      await dom.render(
        createElement(CoMinutesTrayIcon, { size: 18, recording: false }),
      );
      expect(
        dom.container.querySelector('[data-slot="recording-dot"]'),
      ).toBeNull();
      expect(
        dom.container
          .querySelector('[data-component="cominutes-tray-icon"]')
          ?.getAttribute("data-recording"),
      ).toBe("false");

      await dom.render(
        createElement(CoMinutesTrayIcon, { size: 18, recording: true }),
      );
      const dot = dom.container.querySelector('[data-slot="recording-dot"]');
      expect(dot).not.toBeNull();
      expect(dot?.getAttribute("fill")).toBe("#EF4444");
      expect(
        dom.container
          .querySelector('[data-component="cominutes-tray-icon"]')
          ?.getAttribute("data-recording"),
      ).toBe("true");
    });
  });

  test("assets/brand contains strictly valid UTF-8 SVG files with canonical Ditto paths and zero binary files", () => {
    const brandDir = join(import.meta.dir, "..", "..", "..", "assets", "brand");
    const files = readdirSync(brandDir).sort();
    expect(files).toEqual([...EXPECTED_BRAND_SVGS]);

    for (const file of files) {
      expect(file.endsWith(".svg")).toBe(true);
      const bytes = readFileSync(join(brandDir, file));
      expect(bytes.includes(0)).toBe(false);

      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      expect(text.trimStart().startsWith("<svg ")).toBe(true);
      expect(text.trimEnd().endsWith("</svg>")).toBe(true);
      expect(text).toContain(`d="${EXPECTED_PATH_0}"`);
      expect(text).toContain(`d="${EXPECTED_PATH_1}"`);
    }

    const darkMark = readFileSync(
      join(brandDir, "ditto-mark-dark.svg"),
      "utf8",
    );
    const lightMark = readFileSync(
      join(brandDir, "ditto-mark-light.svg"),
      "utf8",
    );
    const currentMark = readFileSync(
      join(brandDir, "ditto-mark-current.svg"),
      "utf8",
    );
    const trayRec = readFileSync(join(brandDir, "tray-recording.svg"), "utf8");
    const appIcon = readFileSync(join(brandDir, "app-icon.svg"), "utf8");

    expect(darkMark).toContain('fill="#FAFAFA"');
    expect(lightMark).toContain('fill="#09090B"');
    expect(currentMark).toContain('fill="currentColor"');
    expect(trayRec).toContain('fill="#EF4444"');
    expect(appIcon).toContain("#1E1E22");
    expect(appIcon).toContain("#09090B");
  });
});

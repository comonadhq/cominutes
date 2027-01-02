import { describe, expect, test } from "bun:test";
import * as pkg from "../src/index";

describe("@cominutes/ui public seam [control:ui-public-seam]", () => {
  test("@cominutes/ui shell exports a module", () => {
    expect(pkg).toBeDefined();
  });

  test("L1: root export hides raw @ui-sdk primitives and vendor controllers behind CoMinutes seam", () => {
    const exportedNames = new Set(Object.keys(pkg));
    const forbiddenVendorExports = [
      "definePrimitive",
      "createPopup",
      "popupState",
      "createSelection",
      "createRovingFocus",
      "createTypeahead",
      "createVirtualizer",
      "createCommandController",
      "createDialogController",
      "createDrawerController",
      "createListboxController",
      "createPopoverController",
      "createRadioGroupController",
      "createSelectController",
      "createSliderController",
      "createSwitchController",
      "createTabsController",
      "agentTools",
    ];
    for (const forbidden of forbiddenVendorExports) {
      expect(exportedNames.has(forbidden)).toBe(false);
    }

    expect(exportedNames.has("DesignTokens")).toBe(true);
    expect(exportedNames.has("createAgentBridge")).toBe(true);
    expect(exportedNames.has("useVirtualList")).toBe(true);
    expect(exportedNames.has("CommandPalette")).toBe(true);
    expect(exportedNames.has("TranscriptStream")).toBe(true);
    expect(exportedNames.has("PrivacyPolicyPill")).toBe(true);
    expect(exportedNames.has("CoMinutesLogo")).toBe(true);
  });
});

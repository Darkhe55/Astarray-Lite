import { describe, expect, it } from "vitest";

import { LITE_PROVIDER_PRESETS } from "../../src/product/provider-presets.js";

describe("provider presets", () => {
  it("exposes a stable, unique catalog that ends with the custom entry", () => {
    expect(LITE_PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(20);
    const ids = LITE_PROVIDER_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const preset of LITE_PROVIDER_PRESETS) {
      expect(preset.id).toMatch(/^[a-z0-9_-]+$/u);
      expect(preset.name.trim()).not.toBe("");
      expect(typeof preset.requiresKey).toBe("boolean");
    }
    expect(LITE_PROVIDER_PRESETS[LITE_PROVIDER_PRESETS.length - 1]?.id).toBe("custom");
  });

  it("keeps every non-custom preset usable without edits", () => {
    for (const preset of LITE_PROVIDER_PRESETS) {
      if (preset.id === "custom") continue;
      expect(preset.model.trim()).not.toBe("");
      expect(preset.baseUrl).toMatch(/^https?:\/\//u);
      expect(new URL(preset.baseUrl).protocol).toMatch(/^https?:$/u);
      expect(preset.docsUrl).toMatch(/^https:\/\//u);
      expect(preset.keyUrl).toMatch(/^https:\/\//u);
    }
  });

  it("marks the local runtimes as keyless", () => {
    const keyless = LITE_PROVIDER_PRESETS.filter((preset) => !preset.requiresKey).map(
      (preset) => preset.id,
    );
    expect(keyless.sort()).toEqual(["lmstudio", "ollama"]);
  });
});

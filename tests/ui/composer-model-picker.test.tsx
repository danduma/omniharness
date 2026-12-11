import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ComposerModelPicker } from "@/components/composer/ComposerModelPicker";
import { t } from "@/lib/i18n";

describe("ComposerModelPicker", () => {
  it("disables an empty model list without adding the saved model as an option", () => {
    const markup = renderToStaticMarkup(
      <ComposerModelPicker value="gemini-4-neon-xhigh" options={[]} onChange={() => {}} themeMode="day" />,
    );

    expect(markup).toContain('disabled=""');
    expect(markup).toContain(t("settings.agents.noModelsReported"));
    expect(markup).not.toContain("gemini-4-neon-xhigh");
  });

  it("renders models reported by the CLI as selectable options", () => {
    const markup = renderToStaticMarkup(
      <ComposerModelPicker
        value="gemini-4-neon-high"
        options={[{ value: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }]}
        onChange={() => {}}
        themeMode="day"
      />,
    );

    expect(markup).toContain('value="gemini-4-neon-high"');
    expect(markup).toContain("Gemini 4 Neon (High)");
    expect(markup).not.toContain('disabled=""');
  });
});

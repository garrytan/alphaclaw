const loadModelConfig = async () =>
  import("../../lib/public/js/lib/model-config.js");

describe("frontend/model-config", () => {
  it("maps openai-codex auth provider to openai", async () => {
    const modelConfig = await loadModelConfig();
    expect(modelConfig.getAuthProviderFromModelProvider("openai-codex")).toBe("openai");
    expect(modelConfig.getAuthProviderFromModelProvider("volcengine-plan")).toBe(
      "volcengine",
    );
    expect(modelConfig.getAuthProviderFromModelProvider("byteplus-plan")).toBe(
      "byteplus",
    );
    expect(modelConfig.getAuthProviderFromModelProvider("minimax-cn")).toBe(
      "minimax",
    );
    expect(modelConfig.getAuthProviderFromModelProvider("google")).toBe("google");
  });

  it("lets CN model selections reuse the MiniMax API key", async () => {
    const modelConfig = await loadModelConfig();
    const keys = modelConfig.getVisibleAiFieldKeys("minimax-cn");
    expect(keys.has("MINIMAX_API_KEY")).toBe(true);
    expect(modelConfig.kProviderLabels["minimax-cn"]).toBe("MiniMax (China)");
  });

  it("returns visible AI field keys for provider", async () => {
    const modelConfig = await loadModelConfig();
    const keys = modelConfig.getVisibleAiFieldKeys("openai-codex");
    expect(keys.has("OPENAI_API_KEY")).toBe(true);
    expect(keys.has("ANTHROPIC_API_KEY")).toBe(false);
    const zaiKeys = modelConfig.getVisibleAiFieldKeys("zai");
    expect(zaiKeys.has("ZAI_API_KEY")).toBe(true);
    const volcengineKeys = modelConfig.getVisibleAiFieldKeys("volcengine-plan");
    expect(volcengineKeys.has("VOLCANO_ENGINE_API_KEY")).toBe(true);
  });

  it("picks featured models in defined preference order", async () => {
    const modelConfig = await loadModelConfig();
    const featured = modelConfig.getFeaturedModels([
      { key: "google/gemini-3.1-pro-preview", label: "Gemini 3.1 Pro" },
      { key: "anthropic/claude-sonnet-5-5", label: "Sonnet 5.5" },
      { key: "anthropic/claude-haiku-5-5", label: "Haiku 5.5" },
      { key: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { key: "openai/gpt-6-luna", label: "GPT-6 Luna" },
      { key: "openai-codex/gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { key: "anthropic/claude-opus-5-5", label: "Opus 5.5" },
      { key: "anthropic/claude-opus-4-8", label: "Opus 4.8" },
      { key: "openai/gpt-5.5", label: "GPT-5.5" },
      { key: "openai/gpt-6-astra", label: "GPT-6 Astra" },
      { key: "openai/gpt-6-sol", label: "GPT-6 Sol" },
      { key: "openai-codex/gpt-5.5", label: "GPT-5.5" },
    ]);

    expect(featured.map((entry) => entry.key)).toEqual([
      "anthropic/claude-opus-5-5",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-haiku-5-5",
      "openai/gpt-6.1-sol",
      "openai/gpt-6-astra",
      "openai/gpt-6-luna",
      "google/gemini-3.1-pro-preview",
    ]);
    expect(featured.map((entry) => entry.featuredLabel)).toEqual([
      "Opus 5.5",
      "Sonnet 5.5",
      "Haiku 5.5",
      "GPT-6.1 Sol",
      "GPT-6 Astra",
      "GPT-6 Luna",
      "Gemini 3.1 Pro",
    ]);
  });

  it("routes the GPT-6 family through Codex OAuth with friendly labels", async () => {
    const modelConfig = await loadModelConfig();
    for (const [key, label] of [
      ["openai/gpt-6.1-sol", "GPT-6.1 Sol"],
      ["openai/gpt-6-astra", "GPT-6 Astra"],
      ["openai/gpt-6-sol", "GPT-6 Sol"],
      ["openai/gpt-6-luna", "GPT-6 Luna"],
    ]) {
      expect(modelConfig.getOnboardingModelProvider({ modelKey: key })).toBe("openai-codex");
      expect(modelConfig.getFriendlyModelLabel(key)).toBe(label);
      expect(
        modelConfig.withAlwaysAvailableModels([]).find((model) => model.key === key),
      ).toEqual(expect.objectContaining({ provider: "openai", agentRuntime: { id: "codex" } }));
    }
  });

  it("features Claude Opus 5.6 ahead of Opus 5.5 when listed in the catalog", async () => {
    const modelConfig = await loadModelConfig();
    const with56 = modelConfig.getFeaturedModels([
      { key: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5" },
      { key: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6" },
    ]);
    expect(with56.map((entry) => [entry.key, entry.featuredLabel])).toEqual([
      ["anthropic/claude-opus-5-6", "Opus 5.6"],
    ]);

    const only55 = modelConfig.getFeaturedModels([
      { key: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5" },
    ]);
    expect(only55.map((entry) => [entry.key, entry.featuredLabel])).toEqual([
      ["anthropic/claude-opus-5-5", "Opus 5.5"],
    ]);
  });

  it("features GPT-6.3 Astra ahead of older Astra rows when listed in the catalog", async () => {
    const modelConfig = await loadModelConfig();
    const row = (id, label) => ({ key: id, label });
    const with63 = modelConfig.getFeaturedModels([
      row("openai/gpt-6-astra", "GPT-6 Astra"),
      row("openai/gpt-6.2-astra", "GPT-6.2 Astra"),
      row("openai/gpt-6.3-astra", "gpt-6.3-astra"),
    ]);
    expect(with63.map((entry) => [entry.key, entry.featuredLabel])).toEqual([
      ["openai/gpt-6.3-astra", "GPT-6.3 Astra"],
    ]);

    const with62 = modelConfig.getFeaturedModels([
      row("openai/gpt-6-astra", "GPT-6 Astra"),
      row("openai/gpt-6.2-astra", "gpt-6.2-astra"),
    ]);
    expect(with62.map((entry) => [entry.key, entry.featuredLabel])).toEqual([
      ["openai/gpt-6.2-astra", "GPT-6.2 Astra"],
    ]);

    const withCodex62 = modelConfig.getFeaturedModels([
      row("openai-codex/gpt-6.2-astra", "gpt-6.2-astra"),
    ]);
    expect(withCodex62.map((entry) => [entry.key, entry.featuredLabel])).toEqual([
      ["openai-codex/gpt-6.2-astra", "GPT-6.2 Astra"],
    ]);

    const withCodex63 = modelConfig.getFeaturedModels([
      row("openai-codex/gpt-6.3-astra", "gpt-6.3-astra"),
    ]);
    expect(withCodex63.map((entry) => [entry.key, entry.featuredLabel])).toEqual([
      ["openai-codex/gpt-6.3-astra", "GPT-6.3 Astra"],
    ]);

    for (const [id, label] of [
      ["openai/gpt-6.3-astra", "GPT-6.3 Astra"],
      ["openai/gpt-6.2-astra", "GPT-6.2 Astra"],
    ]) {
      expect(modelConfig.getFriendlyModelLabel(id)).toBe(label);
      expect(modelConfig.getOnboardingModelProvider({ modelKey: id })).toBe("openai-codex");
    }
  });

  it("does not offer openai/gpt-5.6-ultra, which the pinned OpenClaw cannot route", async () => {
    const modelConfig = await loadModelConfig();
    const catalog = modelConfig.withAlwaysAvailableModels([]);
    expect(catalog.map((model) => model.key)).not.toContain("openai/gpt-5.6-ultra");
    expect(modelConfig.getFriendlyModelLabel("openai/gpt-5.6-ultra")).toBe("openai/gpt-5.6-ultra");
    expect(modelConfig.getOnboardingModelProvider({ modelKey: "openai/gpt-5.6-ultra" })).toBe("openai");
  });

  it("removes deprecated Codex 5.3 models from onboarding", async () => {
    const modelConfig = await loadModelConfig();
    const models = modelConfig.getOnboardingModels([
      { key: "openai/gpt-5.3-codex" },
      { key: "openai-codex/gpt-5.3-codex" },
      { key: "openai/gpt-5.5", agentRuntime: { id: "codex" } },
    ]);

    expect(models.map((model) => model.key)).toEqual(["openai/gpt-5.5"]);
    expect(
      modelConfig.isDeprecatedOnboardingModelKey("openai/gpt-5.3-codex"),
    ).toBe(true);
    expect(
      modelConfig.isDeprecatedOnboardingModelKey("openai/gpt-5.5"),
    ).toBe(false);
  });

  it("uses Codex OAuth for canonical models with the Codex runtime", async () => {
    const modelConfig = await loadModelConfig();
    expect(
      modelConfig.getOnboardingModelProvider({
        modelKey: "openai/gpt-5.5",
        models: [{ key: "openai/gpt-5.5" }],
      }),
    ).toBe("openai-codex");
    expect(
      modelConfig.getOnboardingModelProvider({
        modelKey: "openai/gpt-4.1",
        models: [{ key: "openai/gpt-4.1" }],
      }),
    ).toBe("openai");
  });

  it("keeps canonical GPT-5.5 selectable when live discovery omits it", async () => {
    const modelConfig = await loadModelConfig();
    const catalog = modelConfig.withAlwaysAvailableModels([
      { key: "anthropic/claude-opus-4-6", label: "Opus 4.6" },
    ]);

    expect(catalog).toContainEqual({
      key: "openai/gpt-5.6-sol",
      provider: "openai",
      label: "GPT-5.6 Sol",
      agentRuntime: { id: "codex" },
    });
    expect(catalog).toContainEqual({
      key: "openai/gpt-5.6-terra",
      provider: "openai",
      label: "GPT-5.6 Terra",
      agentRuntime: { id: "codex" },
    });
    expect(catalog).toContainEqual({
      key: "openai/gpt-5.6-luna",
      provider: "openai",
      label: "GPT-5.6 Luna",
      agentRuntime: { id: "codex" },
    });
    expect(catalog).toContainEqual({
      key: "openai/gpt-5.5",
      provider: "openai",
      label: "GPT-5.5",
      agentRuntime: { id: "codex" },
    });
    expect(catalog).toContainEqual({
      key: "openai/gpt-5.4-mini",
      provider: "openai",
      label: "GPT-5.4 Mini",
      agentRuntime: { id: "codex" },
    });
    expect(
      modelConfig.withAlwaysAvailableModels(catalog).filter(
        (model) => model.key === "openai/gpt-5.5",
      ),
    ).toHaveLength(1);

    const enriched = modelConfig.withAlwaysAvailableModels([
      { key: "openai/gpt-5.6-sol", label: "gpt-5.6-sol" },
    ]);
    expect(enriched[0]).toEqual({
      key: "openai/gpt-5.6-sol",
      provider: "openai",
      label: "GPT-5.6 Sol",
      agentRuntime: { id: "codex" },
    });
    expect(modelConfig.getFriendlyModelLabel("openai/gpt-5.5", "gpt-5.5")).toBe(
      "GPT-5.5",
    );
  });
});

const {
  createOpenclawCapabilities,
  kPinnedCapabilities,
  kCapabilityKeys,
} = require("../../lib/server/openclaw-capabilities");

describe("server/openclaw-capabilities pinned answers", () => {
  it("get answers each key from the same constants", async () => {
    const caps = createOpenclawCapabilities();
    for (const key of kCapabilityKeys) {
      expect(await caps.get(key)).toEqual(kPinnedCapabilities[key]);
    }
  });

  it("getAll hands out a copy, so a caller cannot change the constants", async () => {
    const caps = createOpenclawCapabilities();
    const first = await caps.getAll();
    first.buzzChannel = false;
    expect((await caps.getAll()).buzzChannel).toBe(true);
    expect(Object.isFrozen(kPinnedCapabilities)).toBe(true);
    expect(Object.isFrozen(kPinnedCapabilities.restartHandoff)).toBe(true);
  });

  it("rejects an unknown key, including the deleted doctorJsonShape", async () => {
    const caps = createOpenclawCapabilities();
    await expect(caps.get("doctorJsonShape")).rejects.toThrow(/unknown OpenClaw capability/);
    await expect(caps.get("__proto__")).rejects.toThrow(/unknown OpenClaw capability/);
    expect(kCapabilityKeys).not.toContain("doctorJsonShape");
  });
});

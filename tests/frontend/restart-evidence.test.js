import { describeStopEvidenceLines } from "../../lib/public/js/components/watchdog-tab/restart-evidence.js";

describe("frontend/restart-evidence", () => {
  it("an expedited ask reads as cut short by Restart now, never as an OpenClaw refusal (ALPH-17 PR 5)", () => {
    const lines = describeStopEvidenceLines({ stopEvidence: { how: "sigterm", askExit: "expedited", askRefusedLine: null } });
    const graceful = lines.find(([label]) => label === "Graceful stop");
    expect(graceful[1]).toMatch(/^cut short: someone chose Restart now/);
    expect(lines.some(([, text]) => /refused/.test(text))).toBe(false);
  });

  it("a gateway that restarted in place reads as stopped to start a fresh one, never as an OpenClaw refusal (GST-2578)", () => {
    const lines = describeStopEvidenceLines({ stopEvidence: { how: "sigterm", askExit: "restarted_in_place", askRefusedLine: null } });
    expect(lines.find(([label]) => label === "Graceful stop")[1]).toMatch(/restarted inside the same process/);
    expect(lines.some(([, text]) => /refused/.test(text))).toBe(false);
  });

  it("a gateway that closed its port but did not exit reads as stopped after a short wait, never as an OpenClaw refusal (GST-6050)", () => {
    const lines = describeStopEvidenceLines({ stopEvidence: { how: "sigterm", askExit: "closed_not_exited", askRefusedLine: null } });
    expect(lines.find(([label]) => label === "Graceful stop")[1]).toMatch(/closed its port but did not exit/);
    expect(lines.some(([, text]) => /refused/.test(text))).toBe(false);
  });

  it("a non-zero ask exit without a graceful stop still reads as refused", () => {
    const lines = describeStopEvidenceLines({ stopEvidence: { how: "sigterm", askExit: 1, askRefusedLine: "nope" } });
    expect(lines.find(([label]) => label === "Graceful stop")[1]).toBe("OpenClaw refused: nope");
  });
});

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  kWireFrameTypes,
  kMaxFrameBytes,
} = require("../../../lib/server/transcript-delta/constants");
const { buildGoldenScenario, sha256Hex } = require("./golden-scenario");

const fixturesDir = path.join(__dirname, "fixtures");
const cursorGoldenPath = path.join(fixturesDir, "trace-cursor-input-v1-golden.json");
const ndjsonGoldenPath = path.join(fixturesDir, "trace-producer-v1-golden.ndjson");
const shaSumsPath = path.join(fixturesDir, "SHA256SUMS");

const kPinnedCursorSha256 =
  "47c92f955f498bb47c24d45e0c2dfaf6c5251960a7ee866cd999fa0f020ee8d8";
const kPinnedNdjsonSha256 =
  "9f252fc41ff98c7f119a8315cb12950abeadd1373521df5a09f9efa4a7cf0a4b";

describe("Trace Producer Protocol v1 pinned cross-repo golden fixtures", () => {
  it("matches committed SHA256SUMS and pinned SHA-256 digests", () => {
    const cursorRaw = fs.readFileSync(cursorGoldenPath, "utf8");
    const ndjsonRaw = fs.readFileSync(ndjsonGoldenPath, "utf8");
    const sumsRaw = fs.readFileSync(shaSumsPath, "utf8");

    const actualCursorSha = sha256Hex(cursorRaw);
    const actualNdjsonSha = sha256Hex(ndjsonRaw);

    expect(actualCursorSha).toBe(kPinnedCursorSha256);
    expect(actualNdjsonSha).toBe(kPinnedNdjsonSha256);
    expect(sumsRaw).toBe(
      `${kPinnedCursorSha256}  trace-cursor-input-v1-golden.json\n${kPinnedNdjsonSha256}  trace-producer-v1-golden.ndjson\n`,
    );
  });

  it("regenerates byte-identical cursor and NDJSON fixtures covering all 7 frozen wire frames with zero leaked secrets", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-golden-verify-"));
    try {
      const { cursorJson, ndjsonText } = await buildGoldenScenario(scratch);
      const committedCursor = fs.readFileSync(cursorGoldenPath, "utf8");
      const committedNdjson = fs.readFileSync(ndjsonGoldenPath, "utf8");

      expect(cursorJson).toBe(committedCursor);
      expect(ndjsonText).toBe(committedNdjson);

      const lines = ndjsonText.trim().split("\n");
      const seenFrameTypes = new Set();
      for (const line of lines) {
        expect(Buffer.byteLength(line, "utf8") + 1).toBeLessThanOrEqual(kMaxFrameBytes);
        const frame = JSON.parse(line);
        seenFrameTypes.add(frame.type);
        expect(frame.protocol).toBe(1);
      }

      // Every single one of the 7 frozen wire frame types must appear in the golden fixture.
      for (const requiredType of kWireFrameTypes) {
        expect(seenFrameTypes.has(requiredType), `missing wire frame type: ${requiredType}`).toBe(true);
      }

      // Zero test secrets or decoy auth store values may appear anywhere in the NDJSON.
      for (const secret of [
        "GOLDEN_DECOY_NEVER_EMIT",
        "GoldenQuerySecret99",
        "GoldenPassword88",
        "PreSeededSecret77",
        "hunter2",
        "482910",
      ]) {
        expect(ndjsonText).not.toContain(secret);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

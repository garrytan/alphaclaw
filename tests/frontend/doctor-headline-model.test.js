import { describe, expect, it } from "vitest";
import {
  buildDoctorHeadline,
  countRecentFailedRuns,
} from "../../lib/public/js/components/doctor/headline-model.js";

const kNow = Date.parse("2026-11-07T15:00:00Z");
const twoHoursAgo = "2026-11-07T13:00:00Z";

describe("frontend/doctor headline model", () => {
  it("counts consecutive failed runs, newest first", () => {
    const runs = [{ status: "running" }, { status: "failed" }, { status: "failed" }, { status: "completed" }];
    expect(countRecentFailedRuns(runs)).toBe(2);
    expect(buildDoctorHeadline({ doctorStatus: {}, runs: runs.slice(1), nowMs: kNow })).toBe(
      "Doctor's last two runs failed.",
    );
    expect(buildDoctorHeadline({ doctorStatus: {}, runs: [{ status: "failed" }], nowMs: kNow })).toBe(
      "Doctor's last run failed.",
    );
  });

  it("states a failed first runs read instead of Loading…", () => {
    expect(buildDoctorHeadline({ runs: null, loadError: new Error("runs down") })).toBe(
      "Couldn't load Doctor's findings.",
    );
  });

  it("counts in-progress findings with open ones, like the list below", () => {
    const text = buildDoctorHeadline({
      doctorStatus: { lastRunAt: twoHoursAgo },
      runs: [{ status: "completed", statusCounts: { open: 0, working: 2 } }],
      nowMs: kNow,
    });
    expect(text).toMatch(/found two things to fix\.$/);
  });
});

const {
  kConfigUnreadableCodes,
  kConfigUnreadableHint,
  isConfigUnreadableError,
  configUnreadableEnvelope,
  sendIfConfigUnreadable,
  noteConfigUnreadable,
  resetConfigUnreadableNotesForTests,
} = require("../../lib/server/utils/config-unreadable");

const makeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

describe("utils/config-unreadable (fail-closed refusal vocabulary, PR 7)", () => {
  beforeEach(() => {
    resetConfigUnreadableNotesForTests();
  });

  it("recognizes every *_UNREADABLE code and nothing else", () => {
    for (const code of kConfigUnreadableCodes) {
      expect(isConfigUnreadableError(Object.assign(new Error("x"), { code }))).toBe(true);
    }
    expect(isConfigUnreadableError(new Error("plain"))).toBe(false);
    expect(isConfigUnreadableError({ code: "ENOENT" })).toBe(false);
    expect(isConfigUnreadableError(null)).toBe(false);
  });

  it("builds the established 'will not rewrite <file>' envelope with the JSON5 reason for openclaw.json", () => {
    const err = Object.assign(new Error("boom"), {
      code: "OPENCLAW_CONFIG_UNREADABLE",
      configPath: "/data/.openclaw/openclaw.json",
    });
    const body = configUnreadableEnvelope(err);
    expect(body).toMatchObject({
      ok: false,
      code: "config_unreadable",
      file: "openclaw.json",
      sourceCode: "OPENCLAW_CONFIG_UNREADABLE",
      hint: kConfigUnreadableHint,
    });
    expect(body.error).toMatch(/will not rewrite openclaw\.json because it cannot parse it \(OpenClaw allows JSON5/);
    // The raw message (absolute paths, parser internals) never rides along.
    expect(JSON.stringify(body)).not.toMatch(/boom|\/data\//);
  });

  it("names the file from filePath, or a per-code default when the error carries none", () => {
    expect(
      configUnreadableEnvelope(
        Object.assign(new Error("x"), { code: "GOOGLE_STATE_UNREADABLE", filePath: "/x/gogcli/state.json" }),
      ).file,
    ).toBe("state.json");
    expect(configUnreadableEnvelope({ code: "EXEC_APPROVALS_UNREADABLE" }).file).toBe(
      "exec-approvals.json",
    );
    expect(configUnreadableEnvelope({ code: "EXEC_APPROVALS_UNREADABLE" }).error).toMatch(
      /torn write or a hand edit/,
    );
  });

  it("a newer auth schema is a 409 that says nothing was saved, with a README link", () => {
    const error = Object.assign(new Error("uses schema 23; this AlphaClaw reads schemas 12-22."), {
      code: "AUTH_STORE_UNREADABLE",
      reason: "unsupported_schema",
      userVersion: 23,
      supportedSchemas: { min: 12, max: 22 },
    });
    const res = makeRes();
    expect(sendIfConfigUnreadable(res, error)).toBe(true);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({
      reason: "unsupported_schema",
      hint: "Nothing was saved. After updating AlphaClaw, make this change again.",
      docsUrl: "https://github.com/garrytan/alphaclaw#openclaw-version",
      error: "uses schema 23; this AlphaClaw reads schemas 12-22. Nothing was saved. After updating AlphaClaw, make this change again.",
    });
  });

  it("describes SQLite auth failures without instructing operators to edit the database as JSON", () => {
    const body = configUnreadableEnvelope({ code: "AUTH_STORE_UNREADABLE", filePath: "/state/openclaw.sqlite" });
    expect(body).toMatchObject({ code: "config_unreadable", sourceCode: "AUTH_STORE_UNREADABLE", file: "openclaw.sqlite" });
    expect(body.error).toContain("unavailable or has an unsupported format");
    expect(body.hint).toContain("Doctor");
    expect(body.hint).toContain("do not edit SQLite as JSON");
  });

  it("describes .env read failures without instructing operators to edit JSON or leaking paths", () => {
    const err = Object.assign(new Error("EIO: /fixture-root/.env read failed"), {
      code: "ENV_FILE_UNREADABLE",
      filePath: "/fixture-root/.env",
    });
    const body = configUnreadableEnvelope(err);
    expect(body).toMatchObject({
      ok: false,
      code: "config_unreadable",
      sourceCode: "ENV_FILE_UNREADABLE",
      file: ".env",
    });
    expect(body.error).toContain("will not rewrite .env");
    expect(body.error).not.toMatch(/JSON/i);
    expect(body.hint).not.toMatch(/JSON/i);
    expect(JSON.stringify(body)).not.toMatch(/fixture-root/);
  });

  it("sendIfConfigUnreadable answers 503 by default, honors a caller status, and ignores other errors", () => {
    const err = Object.assign(new Error("x"), { code: "TOPIC_REGISTRY_UNREADABLE" });
    const res = makeRes();
    expect(sendIfConfigUnreadable(res, err)).toBe(true);
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("config_unreadable");

    const res409 = makeRes();
    expect(sendIfConfigUnreadable(res409, err, { status: 409 })).toBe(true);
    expect(res409.statusCode).toBe(409);

    const other = makeRes();
    expect(sendIfConfigUnreadable(other, new Error("nope"))).toBe(false);
    expect(other.statusCode).toBeNull();
  });

  it("noteConfigUnreadable records ONE watchdog event per file per process and warns once", () => {
    const insertWatchdogEvent = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = Object.assign(new Error("torn"), {
      code: "GOOGLE_STATE_UNREADABLE",
      filePath: "/tmp/x/state.json",
    });
    expect(noteConfigUnreadable({ error: err, source: "test", insertWatchdogEvent })).toBe(true);
    expect(noteConfigUnreadable({ error: err, source: "test", insertWatchdogEvent })).toBe(false);
    expect(insertWatchdogEvent).toHaveBeenCalledTimes(1);
    expect(insertWatchdogEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "config_unreadable",
        source: "test",
        status: "warning",
        details: expect.objectContaining({ file: "/tmp/x/state.json", code: "GOOGLE_STATE_UNREADABLE" }),
      }),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    // A different file is a different note.
    const other = Object.assign(new Error("torn"), {
      code: "GOOGLE_STATE_UNREADABLE",
      filePath: "/tmp/y/state.json",
    });
    expect(noteConfigUnreadable({ error: other, source: "test", insertWatchdogEvent })).toBe(true);
    expect(noteConfigUnreadable({ error: new Error("not a refusal") })).toBe(false);
    warn.mockRestore();
  });

  it("a throwing watchdog insert never propagates", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = Object.assign(new Error("x"), { code: "EXEC_APPROVALS_UNREADABLE", filePath: "/tmp/z" });
    expect(() =>
      noteConfigUnreadable({
        error: err,
        insertWatchdogEvent: () => {
          throw new Error("db closed");
        },
      }),
    ).not.toThrow();
    warn.mockRestore();
  });
});

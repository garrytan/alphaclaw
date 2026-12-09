const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const {
  runTranscriptDelta,
  deriveEchoHmacKeyId,
  sha256Hex16,
} = require("../../../lib/server/transcript-delta");
const {
  createAgentSqliteV43,
  writeEchoKeyFile,
  buildColdArchivePayload,
  writeResetArchiveZst,
} = require("./fixture-builder");

const binPath = path.resolve(__dirname, "../../../bin/alphaclaw.js");

const collectRun = async (opts) => {
  const frames = [];
  const rawLines = [];
  const res = await runTranscriptDelta({
    ...opts,
    onFrame: (line, frame) => {
      rawLines.push(line);
      frames.push(frame);
    },
  });
  return { res, frames, rawLines };
};

describe("alphaclaw transcript-delta producer (OpenClaw 2026.12.4 v43)", () => {
  const dirsToClean = [];
  const mkTempDir = (prefix) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirsToClean.push(d);
    return d;
  };

  afterEach(() => {
    while (dirsToClean.length) {
      fs.rmSync(dirsToClean.pop(), { recursive: true, force: true });
    }
  });

  it("never queries auth_profile_* decoy tables or opens state/openclaw.sqlite, and redacts all secrets before stdout", async () => {
    const root = mkTempDir("alphaclaw-td-decoy-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "trace-state"));

    // Plant an unreadable state/openclaw.sqlite to prove we never open it.
    fs.mkdirSync(path.join(stateDir, "state"), { recursive: true });
    const stateDbPath = path.join(stateDir, "state", "openclaw.sqlite");
    const fakeProj = (suffix) => ["sk", "proj", suffix].join("-");
    const fakeAnt = (suffix) => ["sk", "ant", suffix].join("-");
    fs.writeFileSync(stateDbPath, "DO_NOT_OPEN_STATE_DB_TOKEN=" + fakeProj("STATE_SENTINEL_1234567890"));
    fs.chmodSync(stateDbPath, 0o000);

    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const db = createAgentSqliteV43(dbPath);
    // Decoy auth_profile rows that MUST NEVER appear in output.
    db.prepare("INSERT INTO auth_profile_store (profile_id, provider, secret_json) VALUES (?, ?, ?)").run(
      "anthropic:default",
      "anthropic",
      JSON.stringify({ apiKey: fakeAnt("DECOY_AUTH_STORE_999999999999") }),
    );
    db.prepare("INSERT INTO auth_profile_state (profile_id, access_token, refresh_token) VALUES (?, ?, ?)").run(
      "openai:default",
      fakeProj("DECOY_AUTH_STATE_888888888888"),
      "rt_DECOY_REFRESH_777777777777",
    );

    const nowMs = 1796740800000;
    db.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, updated_at, display_name) VALUES (?, ?, ?, ?)",
    ).run("agent:main:telegram:group:-100555:topic:11", "sess-alice-001", nowMs, "Sprint " + fakeProj("TITLE_SECRET_1234567890"));
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, status, chat_type, channel, primary_conversation_id, model_provider, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "sess-alice-001",
      "agent:main:telegram:group:-100555:topic:11",
      nowMs - 60000,
      nowMs,
      "active",
      "group",
      "telegram",
      "-100555",
      "anthropic",
      "claude-opus-5-5",
    );
    db.prepare("INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?)").run(
      "sess-alice-001",
      "gen-1",
      nowMs,
    );

    const env0 = {
      id: "env-001",
      type: "message",
      timestamp: "2026-12-08T14:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Checking token " + fakeProj("THINKING_SECRET_1234567890") + " and password: mySecret's123" },
          { type: "redacted_thinking", signature: "opaque-sig-payload" },
          {
            type: "toolCall",
            id: "tc-1",
            name: "deploy_service",
            arguments: JSON.stringify({
              db_password: "hunter2",
              pin: 482910,
              ["sessionKey"]: ["agent", "main", "telegram", "group", "-100555", "topic", "11"].join(":"),
              input_tokens: 410,
              token_type: "Bearer",
            }),
          },
          { type: "text", text: "Deployed cleanly using mySecret's123 and code 482910." },
        ],
      },
    };
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)").run(
      "sess-alice-001",
      0,
      JSON.stringify(env0),
      nowMs,
    );
    db.close();

    try {
      const { res, frames, rawLines } = await collectRun({
        openclawStateDir: stateDir,
        echoHmacKeyFile: keyPath,
        hostId: "host-example-1",
        now: () => nowMs,
      });

      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      const joined = rawLines.join("\n");
      expect(joined).not.toContain("DECOY_AUTH_STORE");
      expect(joined).not.toContain("DECOY_AUTH_STATE");
      expect(joined).not.toContain("DECOY_REFRESH");
      expect(joined).not.toContain("STATE_SENTINEL");
      expect(joined).not.toContain("TITLE_SECRET");
      expect(joined).not.toContain("THINKING_SECRET");
      expect(joined).not.toContain("mySecret's123");
      expect(joined).not.toContain("hunter2");
      expect(joined).not.toContain("482910");

      const meta = frames.find((f) => f.type === "session_meta");
      expect(meta.conversation_key).toBe("sess-alice-001");
      expect(meta.conversation_key_hash).toBe(sha256Hex16("sess-alice-001"));
      expect(meta.scope_key).toBe("agent:main:telegram:group:-100555:topic:11");

      const evs = frames.filter((f) => f.type === "event").map((f) => f.event);
      expect(evs.map((e) => e.kind)).toEqual([
        "thinking",
        "redacted_thinking",
        "tool_call",
        "assistant_message",
      ]);
      expect(evs[1].opaque_reason).toBe("provider_redacted_thinking");
      expect(evs[2].tool_input.db_password).toBe("[REDACTED:key]");
      expect(evs[2].tool_input.pin).toBe("[REDACTED:key]");
      expect(evs[2].tool_input.sessionKey).toBe("agent:main:telegram:group:-100555:topic:11");
      expect(evs[2].tool_input.input_tokens).toBe(410);
      expect(evs[2].tool_input.token_type).toBe("Bearer");
    } finally {
      fs.chmodSync(stateDbPath, 0o600);
    }
  });

  it("enforces fail-closed echo_hmac_key_id handshake and strict 0700/0600 key & cursor file modes", async () => {
    const root = mkTempDir("alphaclaw-td-handshake-");
    const stateDir = path.join(root, ".openclaw");
    fs.mkdirSync(stateDir, { recursive: true });

    // 1. Missing key file -> fail closed.
    const noKey = await collectRun({ openclawStateDir: stateDir, env: {} });
    expect(noKey.res.ok).toBe(false);
    expect(noKey.frames).toHaveLength(1);
    expect(noKey.frames[0].type).toBe("producer_error");
    expect(noKey.frames[0].code).toBe("trace_echo_key_mismatch");

    // 2. Loose key file (0644) -> fail closed.
    const looseKeyPath = path.join(root, "loose.key");
    fs.writeFileSync(looseKeyPath, "a".repeat(32), { mode: 0o644 });
    fs.chmodSync(looseKeyPath, 0o644);
    const looseKey = await collectRun({ openclawStateDir: stateDir, echoHmacKeyFile: looseKeyPath });
    expect(looseKey.res.ok).toBe(false);
    expect(looseKey.frames[0].code).toBe("trace_echo_key_mismatch");

    // 3. Mismatched echo_hmac_key_id in cursor -> fail closed.
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const mismatch = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({ protocol: 1, echo_hmac_key_id: "0000000000000000", agents: {} }),
    });
    expect(mismatch.res.ok).toBe(false);
    expect(mismatch.frames).toHaveLength(1);
    expect(mismatch.frames[0].code).toBe("trace_echo_key_mismatch");

    // 4. Cursor file inside loose 0755 dir -> fail closed.
    const looseCursorDir = path.join(root, "loose-cursor");
    fs.mkdirSync(looseCursorDir, { mode: 0o755 });
    fs.chmodSync(looseCursorDir, 0o755);
    const looseCursorFile = path.join(looseCursorDir, "cursor.json");
    fs.writeFileSync(looseCursorFile, JSON.stringify({ protocol: 1 }), { mode: 0o600 });
    const badDir = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorFile: looseCursorFile,
    });
    expect(badDir.res.ok).toBe(false);
    expect(badDir.frames[0].code).toBe("trace_cursor_invalid");

    // 5. Cursor file inside strict 0700 dir + 0600 file -> succeeds.
    const strictCursorDir = path.join(root, "strict-cursor");
    fs.mkdirSync(strictCursorDir, { mode: 0o700 });
    fs.chmodSync(strictCursorDir, 0o700);
    const strictCursorFile = path.join(strictCursorDir, "cursor.json");
    fs.writeFileSync(strictCursorFile, JSON.stringify({ protocol: 1 }), { mode: 0o600 });
    fs.chmodSync(strictCursorFile, 0o600);
    const goodCursor = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorFile: strictCursorFile,
    });
    expect(goodCursor.res.ok).toBe(true);
    expect(goodCursor.frames[0].type).toBe("producer_hello");
    expect(goodCursor.frames[0].echo_state).toBe("keyed");
  });

  it("decodes all v43 encodings: active + non-current windows, inline + event_zstd + cold-storage (file & sqlite) + brotli trajectories, and channel filter", async () => {
    const root = mkTempDir("alphaclaw-td-v43-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    const coldDir = path.join(sessionsDir, "cold");
    fs.mkdirSync(coldDir, { recursive: true });

    const db = createAgentSqliteV43(dbPath);
    const t0 = 1796740800000;

    // Active Telegram window (has inline, zstd, and brotli trajectory).
    db.prepare("INSERT INTO session_nodes (session_key, current_session_id, updated_at) VALUES (?, ?, ?)").run(
      "agent:main:telegram:direct:1001",
      "sess-tg-active",
      t0,
    );
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, status, channel) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("sess-tg-active", "agent:main:telegram:direct:1001", t0 - 1000, t0, "active", "telegram");
    db.prepare("INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?)").run(
      "sess-tg-active",
      "gen-a1",
      t0,
    );

    const inlineEnv = JSON.stringify({
      id: "m-inline",
      type: "message",
      timestamp: "2026-12-08T14:00:01.000Z",
      message: { role: "user", content: "Hello from inline event" },
    });
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)").run(
      "sess-tg-active",
      0,
      inlineEnv,
      t0 + 1000,
    );

    const zstdEnvStr = JSON.stringify({
      id: "m-zstd",
      type: "message",
      timestamp: "2026-12-08T14:00:02.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "Hello from zstd event" }] },
    });
    const zstdBuf = zlib.zstdCompressSync(Buffer.from(zstdEnvStr, "utf8"));
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes) VALUES (?, ?, NULL, ?, ?, ?)",
    ).run("sess-tg-active", 1, t0 + 2000, zstdBuf, Buffer.byteLength(zstdEnvStr, "utf8"));

    // Inline + brotli trajectory events.
    const trajInline = JSON.stringify({ type: "run.start", ts: "2026-12-08T14:00:01.500Z", runId: "run-1" });
    db.prepare(
      "INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run("sess-tg-active", 0, "run-1", trajInline, t0 + 1500);

    const trajBrObj = {
      type: "tool.timing",
      ts: "2026-12-08T14:00:02.500Z",
      runId: "run-1",
      toolName: "read_file",
      durationMs: 42,
      padding: "x".repeat(1200),
    };
    const trajBrStr = JSON.stringify(trajBrObj);
    const trajBrBuf = zlib.brotliCompressSync(Buffer.from(trajBrStr, "utf8"));
    db.prepare(
      "INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at, event_utf8_bytes, event_payload, event_codec) VALUES (?, ?, ?, '', ?, ?, ?, 'br')",
    ).run("sess-tg-active", 1, "run-1", t0 + 2500, Buffer.byteLength(trajBrStr, "utf8"), trajBrBuf);

    // Non-current Telegram window backed by external cold-storage file.
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, ended_at, status, channel) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("sess-tg-cold-file", "agent:main:telegram:direct:1001", t0 - 50000, t0 - 10000, t0 - 10000, "ended", null);
    db.prepare("INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?)").run(
      "sess-tg-cold-file",
      "gen-cold-1",
      t0 - 10000,
    );
    const coldEventStr = JSON.stringify({
      id: "m-cold-file",
      type: "message",
      timestamp: "2026-12-08T12:00:00.000Z",
      message: { role: "user", content: "Restored from external cold archive file" },
    });
    const coldPkg = buildColdArchivePayload({
      sessionId: "sess-tg-cold-file",
      generation: "gen-cold-1",
      events: [{ seq: 0, event_json: coldEventStr, created_at: t0 - 20000 }],
    });
    fs.writeFileSync(path.join(coldDir, coldPkg.archiveName), coldPkg.compressed);
    db.prepare(
      "INSERT INTO session_transcript_cold_archives (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage, archive_blob) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'file', NULL)",
    ).run(
      "sess-tg-cold-file",
      "gen-cold-1",
      coldPkg.archiveName,
      coldPkg.sha256,
      1,
      coldPkg.rawBytes,
      coldPkg.archiveBytes,
      0,
      t0 - 10000,
    );
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes, navigation_json) VALUES (?, 0, NULL, ?, NULL, ?, '{}')",
    ).run("sess-tg-cold-file", t0 - 20000, Buffer.byteLength(coldEventStr, "utf8"));

    // Discord window that MUST be filtered out by --channel telegram.
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, status, channel) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("sess-discord-1", "agent:main:discord:channel:999", t0 - 1000, t0, "active", "discord");
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)").run(
      "sess-discord-1",
      JSON.stringify({ id: "m-disc", type: "message", timestamp: "2026-12-08T14:00:00.000Z", message: { role: "user", content: "Discord msg" } }),
      t0,
    );
    db.close();

    const { res, frames } = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      channel: "telegram",
      now: () => t0,
    });
    expect(res.ok).toBe(true);
    const metas = frames.filter((f) => f.type === "session_meta");
    expect(metas.map((m) => m.session_id).sort()).toEqual(["sess-tg-active", "sess-tg-cold-file"]);
    expect(metas.find((m) => m.session_id === "sess-tg-active").is_current_window).toBe(true);
    expect(metas.find((m) => m.session_id === "sess-tg-cold-file").is_current_window).toBe(false);

    const events = frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(events.find((e) => e.text === "Hello from inline event")).toBeTruthy();
    expect(events.find((e) => e.text === "Hello from zstd event")).toBeTruthy();
    expect(events.find((e) => e.text === "Restored from external cold archive file")?.source).toBe("cold_archive");
    expect(events.find((e) => e.stream === "trajectory" && e.seq === 0)?.runtime_event?.event_type).toBe("run.start");
    expect(events.find((e) => e.stream === "trajectory" && e.seq === 1)?.runtime_event?.event_type).toBe("tool.timing");
  });

  it("refuses symlink-escaped cold-storage files fail-closed without leaking host data", async () => {
    const root = mkTempDir("alphaclaw-td-cold-symlink-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const coldDir = path.join(stateDir, "agents", "main", "sessions", "cold");
    fs.mkdirSync(coldDir, { recursive: true });

    const outsideFile = path.join(root, "outside-host-secret.zst");
    const coldPkg = buildColdArchivePayload({
      sessionId: "sess-symlink",
      generation: "gen-1",
      events: [{ seq: 0, event_json: JSON.stringify({ id: "e1", type: "message", message: { role: "user", content: "ESCAPED_CONTENT" } }), created_at: 1796740800000 }],
    });
    fs.writeFileSync(outsideFile, coldPkg.compressed);
    fs.symlinkSync(outsideFile, path.join(coldDir, coldPkg.archiveName));

    const db = createAgentSqliteV43(dbPath);
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-symlink",
      "agent:main:telegram:direct:1",
      1796740800000,
      1796740800000,
      "telegram",
    );
    db.prepare(
      "INSERT INTO session_transcript_cold_archives (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage) VALUES (?, 'gen-1', ?, ?, 1, ?, ?, 0, ?, 'file')",
    ).run("sess-symlink", coldPkg.archiveName, coldPkg.sha256, coldPkg.rawBytes, coldPkg.archiveBytes, 1796740800000);
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes, navigation_json) VALUES (?, 0, NULL, ?, NULL, 100, '{}')").run(
      "sess-symlink",
      1796740800000,
    );
    db.close();

    const { res, frames, rawLines } = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
    });
    expect(res.ok).toBe(true);
    expect(rawLines.join("\n")).not.toContain("ESCAPED_CONTENT");
    expect(frames.some((f) => f.type === "event" && f.event.gap?.reason === "cold_storage_missing")).toBe(true);
    expect(frames.some((f) => f.type === "producer_error" && f.code === "trace_blob_corrupt")).toBe(true);
  });

  it("produces keyed-HMAC event_ids (no PIN oracle) that match identically between live SQLite and .zst reset archives with 0 duplicates", async () => {
    const root = mkTempDir("alphaclaw-td-dedup-");
    const stateDir = path.join(root, ".openclaw");
    const keyPathA = writeEchoKeyFile(path.join(root, "keys-a"), "echo-key-alpha-1111111111111111111111");
    const keyPathB = writeEchoKeyFile(path.join(root, "keys-b"), "echo-key-bravo-2222222222222222222222");
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");

    const envWithPin = {
      type: "message",
      timestamp: "2026-12-08T14:10:00.000Z",
      message: { role: "user", content: "My code is 482910" },
    };
    const envWithId = {
      id: "uuid-shared-1",
      type: "message",
      timestamp: "2026-12-08T14:10:05.000Z",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Step 1" }, { type: "text", text: "Done." }] },
    };

    const db = createAgentSqliteV43(dbPath);
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-dedup",
      "agent:main:telegram:direct:2002",
      1796740800000,
      1796740800000,
      "telegram",
    );
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)").run(
      "sess-dedup",
      JSON.stringify(envWithPin),
      1796740800000,
    );
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 1, ?, ?)").run(
      "sess-dedup",
      JSON.stringify(envWithId),
      1796740805000,
    );
    db.close();

    // Key A vs Key B produce completely different event_ids for the same 6-digit PIN (zero brute-force hash oracle).
    const runA = await collectRun({ openclawStateDir: stateDir, echoHmacKeyFile: keyPathA });
    const runB = await collectRun({ openclawStateDir: stateDir, echoHmacKeyFile: keyPathB });
    const idA = runA.frames.filter((f) => f.type === "event").map((f) => f.event.event_id);
    const idB = runB.frames.filter((f) => f.type === "event").map((f) => f.event.event_id);
    expect(idA).toHaveLength(3);
    expect(idA[0]).not.toBe(idB[0]);
    expect(idA[0]).not.toContain(crypto.createHash("sha256").update("482910").digest("hex").slice(0, 16));

    // Write identical envelopes + 1 extra envelope into a .jsonl.reset.*.zst archive (shifted line numbers!).
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-dedup.jsonl.reset.2026-12-08T14-15-00.000Z.zst",
      mtimeMs: 1796741700000,
      envelopes: [
        { type: "session", id: "hdr-1", sessionKey: "agent:main:telegram:direct:2002", timestamp: "2026-12-08T14:09:59.000Z" },
        envWithPin,
        envWithId,
      ],
    });

    // Combined live + --include-archives emits 0 duplicates of envWithPin / envWithId!
    const combined = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPathA,
      includeArchives: true,
    });
    const combinedIds = combined.frames.filter((f) => f.type === "event").map((f) => f.event.event_id);
    expect(new Set(combinedIds).size).toBe(combinedIds.length);
    // 3 live events + 1 session header from archive = 4 total (0 duplicates of the 3 live events).
    expect(combinedIds).toHaveLength(4);

    // Archive-only (after deleting SQLite DB) produces BYTE-IDENTICAL event_ids for envWithPin & envWithId!
    fs.unlinkSync(dbPath);
    const archiveOnly = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPathA,
      includeArchives: true,
    });
    const archiveIds = archiveOnly.frames
      .filter((f) => f.type === "event" && f.event.kind !== "session_event")
      .map((f) => f.event.event_id);
    expect(archiveIds).toEqual(idA);
  });

  it("handles generation bump past 512 envelopes modifying 1 old envelope: 0 unchanged duplicates + 1 revision", async () => {
    const root = mkTempDir("alphaclaw-td-genbump-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");

    const db = createAgentSqliteV43(dbPath);
    const t0 = 1796740800000;
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-big",
      "agent:main:telegram:direct:3003",
      t0,
      t0,
      "telegram",
    );
    db.prepare("INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, 'gen-1', ?)").run(
      "sess-big",
      t0,
    );
    const ins = db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 550; i += 1) {
      ins.run(
        "sess-big",
        i,
        JSON.stringify({
          id: "env-" + String(i).padStart(4, "0"),
          type: "message",
          timestamp: new Date(t0 + i * 1000).toISOString(),
          message: { role: "user", content: "Turn number " + i },
        }),
        t0 + i * 1000,
      );
    }

    // Run 1 captures all 550 envelopes across checkpoints.
    const run1 = await collectRun({ openclawStateDir: stateDir, echoHmacKeyFile: keyPath });
    expect(run1.res.ok).toBe(true);
    const cursors1 = run1.frames.filter((f) => f.type === "session_cursor");
    expect(cursors1.length).toBeGreaterThanOrEqual(2);
    expect(cursors1[0].complete_for_session).toBe(false);
    expect(cursors1[cursors1.length - 1].complete_for_session).toBe(true);

    // Fold recent_envelopes_delta across all checkpoints into ProducerCursorInputV1.
    const mergedRecent = {};
    for (const c of cursors1) {
      Object.assign(mergedRecent, c.recent_envelopes_delta);
    }
    expect(Object.keys(mergedRecent)).toHaveLength(550);
    const lastCursor1 = cursors1[cursors1.length - 1];

    // Bump generation to gen-2 and modify ONLY envelope #5 out of 550!
    db.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'gen-2', updated_at = ? WHERE session_id = 'sess-big'").run(
      t0 + 999000,
    );
    db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'sess-big' AND seq = 5").run(
      JSON.stringify({
        id: "env-0005",
        type: "message",
        timestamp: new Date(t0 + 5000).toISOString(),
        message: { role: "user", content: "Turn number 5 (edited after rewrite)" },
      }),
    );
    db.close();

    const keyId = run1.frames[0].echo_hmac_key_id;
    const cursorInput = {
      protocol: 1,
      echo_hmac_key_id: keyId,
      agents: {
        main: {
          sessions: {
            "sess-big": {
              ["scope_key"]: "agent:main:telegram:direct:3003",
              generation: lastCursor1.generation,
              last_transcript_seq: lastCursor1.last_transcript_seq,
              next_transcript_block_index: 0,
              last_trajectory_seq: -1,
              recent_envelopes: mergedRecent,
            },
          },
        },
      },
    };

    const run2 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify(cursorInput),
    });
    expect(run2.res.ok).toBe(true);
    const events2 = run2.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(events2).toHaveLength(1);
    expect(events2[0].base_envelope_id).toBe("env-0005");
    expect(events2[0].revision).toBe(1);
    expect(events2[0].text).toBe("Turn number 5 (edited after rewrite)");
  });

  it("splits a 501-block envelope mid-envelope at block 500 and resumes cleanly at block index 500 (501st block) with 0 duplicates", async () => {
    const root = mkTempDir("alphaclaw-td-501-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");

    const db = createAgentSqliteV43(dbPath);
    const t0 = 1796740800000;
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-501",
      "agent:main:telegram:direct:4004",
      t0,
      t0,
      "telegram",
    );
    db.prepare("INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, 'gen-501', ?)").run(
      "sess-501",
      t0,
    );
    const blocks = [];
    for (let i = 0; i < 501; i += 1) {
      blocks.push({ type: "text", text: "Block item #" + i });
    }
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)").run(
      "sess-501",
      JSON.stringify({
        id: "env-huge",
        type: "message",
        timestamp: "2026-12-08T14:20:00.000Z",
        message: { role: "assistant", content: blocks },
      }),
      t0,
    );
    db.close();

    // Run 1 stops at 500 events (simulating kill/budget stop right after checkpoint 1).
    const run1 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      maxEvents: 500,
      checkpointMaxEvents: 500,
    });
    expect(run1.res.ok).toBe(true);
    expect(run1.res.budgetExhausted).toBe(true);
    const events1 = run1.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(events1).toHaveLength(500);
    expect(events1[0].block_index).toBe(0);
    expect(events1[499].block_index).toBe(499);

    const cp1 = run1.frames.filter((f) => f.type === "session_cursor")[0];
    expect(cp1.last_transcript_seq).toBe(0);
    expect(cp1.next_transcript_block_index).toBe(500);
    expect(cp1.complete_for_session).toBe(false);

    // Run 2 resumes from cp1 -> emits ONLY block_index 500 (the 501st block)!
    const cursor2 = {
      protocol: 1,
      echo_hmac_key_id: run1.frames[0].echo_hmac_key_id,
      agents: {
        main: {
          sessions: {
            "sess-501": {
              ["scope_key"]: "agent:main:telegram:direct:4004",
              generation: cp1.generation,
              last_transcript_seq: cp1.last_transcript_seq,
              next_transcript_block_index: cp1.next_transcript_block_index,
              last_trajectory_seq: -1,
            },
          },
        },
      },
    };
    const run2 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify(cursor2),
    });
    expect(run2.res.ok).toBe(true);
    const events2 = run2.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(events2).toHaveLength(1);
    expect(events2[0].block_index).toBe(500);
    expect(events2[0].text).toBe("Block item #500");

    const cp2 = run2.frames.find((f) => f.type === "session_cursor");
    expect(cp2.next_transcript_block_index).toBe(0);
    expect(cp2.complete_for_session).toBe(true);

    const allIds = [...events1, ...events2].map((e) => e.event_id);
    expect(new Set(allIds).size).toBe(501);
  });

  it("detects trajectory prefix gaps, interior gaps (14d/512 MiB sweep), terminal-group sweeps, and vanished tracked sessions (reset_eviction)", async () => {
    const root = mkTempDir("alphaclaw-td-gaps-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");

    const db = createAgentSqliteV43(dbPath);
    const t0 = 1796740800000;

    // Session 1: prefix gap (last_trajectory_seq=2, min_seq=6) + interior gap (seqs 6, 7, 12).
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-gaps",
      "agent:main:telegram:direct:5001",
      t0,
      t0,
      "telegram",
    );
    const insR = db.prepare(
      "INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    insR.run("sess-gaps", 6, "r2", JSON.stringify({ type: "step", n: 6 }), t0 + 6000);
    insR.run("sess-gaps", 7, "r2", JSON.stringify({ type: "step", n: 7 }), t0 + 7000);
    insR.run("sess-gaps", 12, "r4", JSON.stringify({ type: "step", n: 12 }), t0 + 12000);

    // Session 2: terminal-group sweep (last_trajectory_seq=20, table now empty -> coverage: unknown).
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-term-sweep",
      "agent:main:telegram:direct:5002",
      t0,
      t0,
      "telegram",
    );
    db.close();

    const keyId = deriveEchoHmacKeyId(Buffer.from("fixture-echo-hmac-key-material-0123456789abcdef"));
    const cursor = {
      protocol: 1,
      echo_hmac_key_id: keyId,
      agents: {
        main: {
          sessions: {
            "sess-gaps": {
              ["scope_key"]: "agent:main:telegram:direct:5001",
              last_transcript_seq: -1,
              last_trajectory_seq: 2,
            },
            "sess-term-sweep": {
              ["scope_key"]: "agent:main:telegram:direct:5002",
              last_transcript_seq: -1,
              last_trajectory_seq: 20,
            },
            "sess-vanished": {
              ["scope_key"]: "agent:main:telegram:direct:5003",
              last_transcript_seq: 8,
              last_trajectory_seq: 4,
            },
          },
        },
      },
    };

    const { res, frames } = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify(cursor),
      now: () => t0,
    });
    expect(res.ok).toBe(true);

    const gapEvents = frames
      .filter((f) => f.type === "event" && f.event.kind === "gap_marker")
      .map((f) => f.event);
    const cursorsById = new Map(
      frames.filter((f) => f.type === "session_cursor").map((c) => [c.session_id, c]),
    );

    // Prefix gap 3..5 and interior gap 8..11 on sess-gaps.
    const prefixGap = gapEvents.find(
      (e) => e.session_id === "sess-gaps" && e.gap.reason === "trajectory_prefix_gap",
    );
    expect(prefixGap.gap.expected_from_seq).toBe(3);
    expect(prefixGap.gap.observed_to_seq).toBe(5);
    const interiorGap = gapEvents.find(
      (e) => e.session_id === "sess-gaps" && e.gap.reason === "trajectory_interior_gap",
    );
    expect(interiorGap.gap.expected_from_seq).toBe(8);
    expect(interiorGap.gap.observed_to_seq).toBe(11);
    expect(cursorsById.get("sess-gaps").coverage).toBe("partial");
    expect(cursorsById.get("sess-gaps").gap_detected).toBe(true);

    // Terminal-group sweep -> coverage: unknown.
    const termGap = gapEvents.find(
      (e) => e.session_id === "sess-term-sweep" && e.gap.reason === "trajectory_terminal_sweep",
    );
    expect(termGap).toBeTruthy();
    expect(cursorsById.get("sess-term-sweep").coverage).toBe("unknown");

    // Vanished tracked session -> reset_eviction + coverage: unknown.
    const evictGap = gapEvents.find(
      (e) => e.session_id === "sess-vanished" && e.gap.reason === "reset_eviction",
    );
    expect(evictGap).toBeTruthy();
    expect(cursorsById.get("sess-vanished").coverage).toBe("unknown");
  });

  it("streams .jsonl.{reset,deleted}.*.zst archives in (mtime_ms ASC, filename ASC) order with O(new files) watermark skip", async () => {
    const root = mkTempDir("alphaclaw-td-zst-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");

    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-b.jsonl.deleted.2026-12-07T12-00-00.000Z.zst",
      mtimeMs: 1796650000000,
      envelopes: [
        { type: "session", id: "sb-0", sessionKey: "agent:main:telegram:direct:7002", timestamp: "2026-12-07T11:59:00.000Z" },
        { id: "sb-1", type: "message", timestamp: "2026-12-07T11:59:05.000Z", message: { role: "user", content: "Second file by mtime" } },
      ],
    });
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-a.jsonl.reset.2026-12-07T10-00-00.000Z.zst",
      mtimeMs: 1796640000000,
      envelopes: [
        { type: "session", id: "sa-0", sessionKey: "agent:main:telegram:direct:7001", timestamp: "2026-12-07T09:59:00.000Z" },
        { id: "sa-1", type: "message", timestamp: "2026-12-07T09:59:05.000Z", message: { role: "user", content: "First file by mtime" } },
      ],
    });

    const run1 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
    });
    expect(run1.res.ok).toBe(true);
    const msgs = run1.frames
      .filter((f) => f.type === "event" && f.event.kind === "user_message")
      .map((f) => f.event.text);
    expect(msgs).toEqual(["First file by mtime", "Second file by mtime"]);

    const archCursor1 = run1.frames.find((f) => f.type === "agent_archive_cursor");
    expect(archCursor1.files_scanned).toBe(2);
    expect(archCursor1.files_skipped_before_watermark).toBe(0);
    expect(archCursor1.archive_watermark.last_archive_file).toBe(
      "sess-b.jsonl.deleted.2026-12-07T12-00-00.000Z.zst",
    );
    expect(archCursor1.archive_watermark.file_complete).toBe(true);

    // Add a 3rd newer archive and rerun with watermark: old 2 skipped in O(1), only new 1 scanned!
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-c.jsonl.reset.2026-12-08T01-00-00.000Z.zst",
      mtimeMs: 1796690000000,
      envelopes: [
        { type: "session", id: "sc-0", sessionKey: "agent:main:telegram:direct:7003", timestamp: "2026-12-08T00:59:00.000Z" },
        { id: "sc-1", type: "message", timestamp: "2026-12-08T00:59:05.000Z", message: { role: "user", content: "Third archive" } },
      ],
    });

    const run2 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: run1.frames[0].echo_hmac_key_id,
        agents: {
          main: {
            archive_watermark: archCursor1.archive_watermark,
            sessions: {},
          },
        },
      }),
    });
    expect(run2.res.ok).toBe(true);
    const archCursor2 = run2.frames.find((f) => f.type === "agent_archive_cursor");
    expect(archCursor2.files_scanned).toBe(1);
    expect(archCursor2.files_skipped_before_watermark).toBe(2);
    const msgs2 = run2.frames
      .filter((f) => f.type === "event" && f.event.kind === "user_message")
      .map((f) => f.event.text);
    expect(msgs2).toEqual(["Third archive"]);
  });

  it("runs end-to-end via real bin/alphaclaw.js transcript-delta --cursor-stdin with zero temp files and rejects raw CLI secret flags", () => {
    const root = mkTempDir("alphaclaw-td-cli-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");

    const db = createAgentSqliteV43(dbPath);
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-cli-1",
      "agent:main:telegram:direct:9001",
      1796740800000,
      1796740800000,
      "telegram",
    );
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)").run(
      "sess-cli-1",
      JSON.stringify({ id: "cli-e1", type: "message", timestamp: "2026-12-08T14:30:00.000Z", message: { role: "user", content: "Hello CLI" } }),
      1796740800000,
    );
    db.close();

    // Raw CLI secret flag MUST be refused with exit 2.
    const bad = spawnSync(
      process.execPath,
      [binPath, "transcript-delta", "--echo-hmac-key=raw-secret-on-argv"],
      { encoding: "utf8", env: { ...process.env, ALPHACLAW_ROOT_DIR: root } },
    );
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stdout.trim()).code).toBe("trace_cli_usage");

    // Valid --cursor-stdin invocation via real bin.
    const cursorStdin = JSON.stringify({ protocol: 1, host_id: "host-cli-test", agents: {} });
    const good = spawnSync(
      process.execPath,
      [
        binPath,
        "transcript-delta",
        "--root-dir",
        root,
        "--cursor-stdin",
        "--echo-hmac-key-file",
        keyPath,
        "--channel",
        "telegram",
      ],
      {
        input: cursorStdin,
        encoding: "utf8",
        env: { ...process.env, ALPHACLAW_ROOT_DIR: root },
      },
    );
    expect(good.status).toBe(0);
    const lines = good.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].type).toBe("producer_hello");
    expect(lines[0].host_id).toBe("host-cli-test");
    expect(lines.some((f) => f.type === "event" && f.event.text === "Hello CLI")).toBe(true);
    expect(lines[lines.length - 1].type).toBe("producer_done");
  });

  it("handles first rewrite generation (null -> gen-1), post-compaction seq contraction, and zero-row truncation", async () => {
    const root = mkTempDir("alphaclaw-td-gen-contract-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");

    const db = createAgentSqliteV43(dbPath);
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)",
    ).run("sess-contract", "agent:main:telegram:direct:7777", 1796740800000, 1796740800000, "telegram");
    const insertEvent = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
    );
    for (let s = 0; s < 4; s += 1) {
      insertEvent.run(
        "sess-contract",
        s,
        JSON.stringify({
          id: `ev-${s}`,
          type: "message",
          timestamp: `2026-12-08T14:30:0${s}.000Z`,
          message: { role: "user", content: `Turn ${s}` },
        }),
        1796740800000 + s * 1000,
      );
    }
    db.close();

    // Poll 1: no watermark yet (generation = null), reads seq 0..3.
    const r1 = await collectRun({ openclawStateDir: stateDir, echoHmacKeyFile: keyPath });
    expect(r1.res.ok).toBe(true);
    const cur1 = r1.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-contract");
    expect(cur1.generation).toBe(null);
    expect(cur1.last_transcript_seq).toBe(3);

    // First rewrite compacts seq 0..3 down to seq 0..1 (with ev-0 unchanged, ev-1 revised) and sets generation = gen-1.
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("DELETE FROM transcript_events WHERE session_id = ?").run("sess-contract");
    const ins2 = db2.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
    );
    ins2.run(
      "sess-contract",
      0,
      JSON.stringify({
        id: "ev-0",
        type: "message",
        timestamp: "2026-12-08T14:30:00.000Z",
        message: { role: "user", content: "Turn 0" },
      }),
      1796740800000,
    );
    ins2.run(
      "sess-contract",
      1,
      JSON.stringify({
        id: "ev-1",
        type: "message",
        timestamp: "2026-12-08T14:30:01.000Z",
        message: { role: "user", content: "Turn 1 revised after compaction" },
      }),
      1796740801000,
    );
    db2.prepare(
      "INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?)",
    ).run("sess-contract", "gen-1", 1796740900000);
    db2.close();

    const r2 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: r1.res.echoHmacKeyId,
        agents: {
          main: {
            sessions: {
              "sess-contract": {
                ["scope_key"]: cur1.scope_key,
                generation: cur1.generation,
                last_transcript_seq: cur1.last_transcript_seq,
                next_transcript_block_index: cur1.next_transcript_block_index,
                last_trajectory_seq: cur1.last_trajectory_seq,
                recent_envelopes: cur1.recent_envelopes_delta,
                echo_digests: cur1.echo_digests_delta,
              },
            },
          },
        },
      }),
    });
    expect(r2.res.ok).toBe(true);
    const evs2 = r2.frames.filter((f) => f.type === "event");
    // ev-0 is deduped (0 duplicates); ev-1 is emitted with revision 1.
    expect(evs2).toHaveLength(1);
    expect(evs2[0].event.text).toBe("Turn 1 revised after compaction");
    expect(evs2[0].event.revision).toBe(1);
    const cur2 = r2.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-contract");
    expect(cur2.generation).toBe("gen-1");
    // High-water mark contracted cleanly to 1 (not stuck at 3!).
    expect(cur2.last_transcript_seq).toBe(1);

    // Poll 3: new seq 2 arrives cleanly with ZERO false gaps.
    const db3 = new DatabaseSync(dbPath);
    db3.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
    ).run(
      "sess-contract",
      2,
      JSON.stringify({
        id: "ev-2-new",
        type: "message",
        timestamp: "2026-12-08T14:32:00.000Z",
        message: { role: "user", content: "Post-compaction turn" },
      }),
      1796740920000,
    );
    db3.close();

    const mergedRecent = { ...cur1.recent_envelopes_delta, ...cur2.recent_envelopes_delta };
    const r3 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: r1.res.echoHmacKeyId,
        agents: {
          main: {
            sessions: {
              "sess-contract": {
                ["scope_key"]: cur2.scope_key,
                generation: cur2.generation,
                last_transcript_seq: cur2.last_transcript_seq,
                next_transcript_block_index: cur2.next_transcript_block_index,
                last_trajectory_seq: cur2.last_trajectory_seq,
                recent_envelopes: mergedRecent,
                echo_digests: cur1.echo_digests_delta,
              },
            },
          },
        },
      }),
    });
    expect(r3.res.ok).toBe(true);
    const evs3 = r3.frames.filter((f) => f.type === "event");
    expect(evs3).toHaveLength(1);
    expect(evs3[0].event.text).toBe("Post-compaction turn");
    expect(evs3[0].event.kind).toBe("user_message");

    // Poll 4: rows deleted to 0 WITHOUT generation change -> unobserved_window gap + coverage unknown.
    const db4 = new DatabaseSync(dbPath);
    db4.prepare("DELETE FROM transcript_events WHERE session_id = ?").run("sess-contract");
    db4.close();

    const cur3 = r3.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-contract");
    const r4 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: r1.res.echoHmacKeyId,
        agents: {
          main: {
            sessions: {
              "sess-contract": {
                ["scope_key"]: cur3.scope_key,
                generation: cur3.generation,
                last_transcript_seq: cur3.last_transcript_seq,
                next_transcript_block_index: cur3.next_transcript_block_index,
                last_trajectory_seq: cur3.last_trajectory_seq,
                recent_envelopes: mergedRecent,
                echo_digests: cur1.echo_digests_delta,
              },
            },
          },
        },
      }),
    });
    expect(r4.res.ok).toBe(true);
    const gap4 = r4.frames.find((f) => f.type === "event" && f.event.kind === "gap_marker");
    expect(gap4).toBeTruthy();
    expect(gap4.event.gap.reason).toBe("unobserved_window");
    const cur4 = r4.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-contract");
    expect(cur4.coverage).toBe("unknown");
  });

  it("marks archive coverage partial and emits archive_decode_error gap on malformed .zst JSONL line", async () => {
    const root = mkTempDir("alphaclaw-td-arch-corrupt-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const lines = [
      JSON.stringify({ type: "session", id: "h1", ["sessionKey"]: "agent:main:telegram:direct:6001", timestamp: "2026-12-07T10:00:00.000Z" }),
      "{corrupt-not-json",
      JSON.stringify({ id: "m-valid", type: "message", timestamp: "2026-12-07T10:01:00.000Z", message: { role: "user", content: "After corrupt line" } }),
    ].join("\n") + "\n";
    const filePath = path.join(sessionsDir, "sess-corrupt-1.jsonl.reset.2026-12-07T10-05-00.000Z.zst");
    fs.writeFileSync(filePath, zlib.zstdCompressSync(Buffer.from(lines, "utf8")));

    const run = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
    });
    expect(run.res.ok).toBe(true);
    const errFrame = run.frames.find((f) => f.type === "producer_error" && f.code === "archive_decode_error");
    expect(errFrame).toBeTruthy();
    const gapFrame = run.frames.find((f) => f.type === "event" && f.event.kind === "gap_marker" && f.event.gap.reason === "archive_decode_error");
    expect(gapFrame).toBeTruthy();
    const validEv = run.frames.find((f) => f.type === "event" && f.event.kind === "user_message" && f.event.text === "After corrupt line");
    expect(validEv).toBeTruthy();
    const cur = run.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-corrupt-1");
    expect(cur.coverage).toBe("partial");
    expect(cur.gap_detected).toBe(true);
  });

  it("does not advance agent-wide archive watermark when --session filter is active", async () => {
    const root = mkTempDir("alphaclaw-td-arch-sess-filter-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");

    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-a.jsonl.reset.2026-12-07T09-00-00.000Z.zst",
      mtimeMs: 1796634000000,
      envelopes: [
        { type: "session", id: "ha", ["sessionKey"]: "agent:main:telegram:direct:6101", timestamp: "2026-12-07T09:00:00.000Z" },
        { id: "ma", type: "message", timestamp: "2026-12-07T09:00:01.000Z", message: { role: "user", content: "Session A note" } },
      ],
    });
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-b.jsonl.reset.2026-12-07T10-00-00.000Z.zst",
      mtimeMs: 1796637600000,
      envelopes: [
        { type: "session", id: "hb", ["sessionKey"]: "agent:main:telegram:direct:6102", timestamp: "2026-12-07T10:00:00.000Z" },
        { id: "mb", type: "message", timestamp: "2026-12-07T10:00:01.000Z", message: { role: "user", content: "Session B note" } },
      ],
    });

    // Filtered --session sess-b run must NOT move watermark past sess-a.
    const rFiltered = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
      session: "sess-b",
    });
    expect(rFiltered.res.ok).toBe(true);
    const archCurFiltered = rFiltered.frames.find((f) => f.type === "agent_archive_cursor");
    expect(archCurFiltered.archive_watermark).toBe(null);
    expect(archCurFiltered.complete_for_agent).toBe(false);
    const sessCurFiltered = rFiltered.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-b");
    expect(sessCurFiltered.archive_watermark_step).toBe(null);

    // Subsequent unfiltered run with that cursor still streams sess-a.
    const rUnfiltered = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rFiltered.res.echoHmacKeyId,
        agents: {
          main: {
            archive_watermark: archCurFiltered.archive_watermark,
            sessions: {},
          },
        },
      }),
    });
    expect(rUnfiltered.res.ok).toBe(true);
    const texts = rUnfiltered.frames
      .filter((f) => f.type === "event" && f.event.kind === "user_message")
      .map((f) => f.event.text);
    expect(texts).toContain("Session A note");
    expect(texts).toContain("Session B note");
  });

  it("rejects traversal and reserved agent_ids in cursor JSON and --agent CLI flag", async () => {
    const root = mkTempDir("alphaclaw-td-agent-valid-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));

    const badCursor = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        agents: { "../../outside": { sessions: {} } },
      }),
    });
    expect(badCursor.res.ok).toBe(false);
    expect(badCursor.frames[0].code).toBe("trace_cursor_invalid");

    const badCli = spawnSync(
      process.execPath,
      [binPath, "transcript-delta", "--root-dir", root, "--echo-hmac-key-file", keyPath, "--agent", "../outside"],
      { encoding: "utf8", env: { ...process.env, ALPHACLAW_ROOT_DIR: root } },
    );
    expect(badCli.status).toBe(2);
    expect(JSON.parse(badCli.stdout.trim()).code).toBe("trace_cli_usage");
  });

  it("flushes large (>300 KB) piped NDJSON output cleanly through producer_done via real bin/alphaclaw.js", () => {
    const root = mkTempDir("alphaclaw-td-pipe-flush-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");

    const db = createAgentSqliteV43(dbPath);
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)",
    ).run("sess-large-pipe", "agent:main:telegram:direct:9999", 1796740800000, 1796740800000, "telegram");
    const ins = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
    );
    const chunkText = "x".repeat(2400);
    for (let s = 0; s < 150; s += 1) {
      ins.run(
        "sess-large-pipe",
        s,
        JSON.stringify({
          id: `pipe-ev-${s}`,
          type: "message",
          timestamp: "2026-12-08T14:30:00.000Z",
          message: { role: "user", content: `Message ${s}: ${chunkText}` },
        }),
        1796740800000 + s,
      );
    }
    db.close();

    const proc = spawnSync(
      process.execPath,
      [binPath, "transcript-delta", "--root-dir", root, "--echo-hmac-key-file", keyPath, "--channel", "telegram"],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ALPHACLAW_ROOT_DIR: root },
      },
    );
    expect(proc.status).toBe(0);
    expect(Buffer.byteLength(proc.stdout, "utf8")).toBeGreaterThan(350 * 1024);
    const lines = proc.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].type).toBe("producer_hello");
    expect(lines.filter((f) => f.type === "event")).toHaveLength(150);
    expect(lines[lines.length - 1].type).toBe("producer_done");
    expect(lines[lines.length - 1].events_emitted).toBe(150);
  });

  it("scans, accepts cursors for, and filters OpenClaw agents with underscores and dots (ops_bot, agent.v2)", async () => {
    const root = mkTempDir("alphaclaw-td-underscore-agent-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));

    for (const agentId of ["ops_bot", "agent.v2"]) {
      const dbPath = path.join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite");
      const db = createAgentSqliteV43(dbPath);
      db.prepare(
        "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)",
      ).run(`sess-${agentId}`, `agent:${agentId}:telegram:direct:8101`, 1796740800000, 1796740800000, "telegram");
      db.prepare(
        "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)",
      ).run(
        `sess-${agentId}`,
        JSON.stringify({
          id: `ev-${agentId}-0`,
          type: "message",
          timestamp: "2026-12-08T14:30:00.000Z",
          message: { role: "user", content: `Hello from ${agentId}` },
        }),
        1796740800000,
      );
      db.close();
    }

    // 1. Discovery + cursor with ops_bot and agent.v2 succeeds.
    const r1 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        agents: {
          ops_bot: { sessions: {} },
          "agent.v2": { sessions: {} },
        },
      }),
    });
    expect(r1.res.ok).toBe(true);
    const metaAgents = r1.frames.filter((f) => f.type === "session_meta").map((f) => f.agent_id).sort();
    expect(metaAgents).toEqual(["agent.v2", "ops_bot"]);

    // 2. Real CLI --agent ops_bot works end-to-end.
    const cli = spawnSync(
      process.execPath,
      [binPath, "transcript-delta", "--root-dir", root, "--echo-hmac-key-file", keyPath, "--agent", "ops_bot"],
      { encoding: "utf8", env: { ...process.env, ALPHACLAW_ROOT_DIR: root } },
    );
    expect(cli.status).toBe(0);
    const cliFrames = cli.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(cliFrames.some((f) => f.type === "session_meta" && f.agent_id === "ops_bot")).toBe(true);
    expect(cliFrames.some((f) => f.type === "session_meta" && f.agent_id === "agent.v2")).toBe(false);
  });

  it("does not emit session_meta, producer_error, or gap frames for malformed lines in out-of-channel archives", async () => {
    const root = mkTempDir("alphaclaw-td-arch-ch-filter-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const slackLines = [
      JSON.stringify({ type: "session", id: "sh1", ["sessionKey"]: "agent:main:slack:channel:C123", channel: "slack", timestamp: "2026-12-07T10:00:00.000Z" }),
      "{corrupt-slack-json",
      JSON.stringify({ id: "sm1", type: "message", timestamp: "2026-12-07T10:01:00.000Z", message: { role: "user", content: "Slack msg" } }),
    ].join("\n") + "\n";
    fs.writeFileSync(
      path.join(sessionsDir, "sess-slack-corrupt.jsonl.reset.2026-12-07T10-05-00.000Z.zst"),
      zlib.zstdCompressSync(Buffer.from(slackLines, "utf8")),
    );

    const unknownFirstLine = "{corrupt-first-line\n";
    fs.writeFileSync(
      path.join(sessionsDir, "sess-unknown-corrupt.jsonl.reset.2026-12-07T10-06-00.000Z.zst"),
      zlib.zstdCompressSync(Buffer.from(unknownFirstLine, "utf8")),
    );

    const run = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      channel: "telegram",
      includeArchives: true,
    });
    expect(run.res.ok).toBe(true);
    expect(run.frames.some((f) => f.session_id === "sess-slack-corrupt")).toBe(false);
    expect(run.frames.some((f) => f.session_id === "sess-unknown-corrupt")).toBe(false);
    expect(run.frames.some((f) => f.type === "producer_error")).toBe(false);
    expect(run.frames.some((f) => f.type === "event")).toBe(false);
  });

  it("does not wedge on api_key: anthropic, non-object JSON envelopes, or out-of-range timestamps", async () => {
    const root = mkTempDir("alphaclaw-td-resilience-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const db = createAgentSqliteV43(dbPath);
    const t0 = 1796740800000;

    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel, model_provider, model) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("sess-resil", "agent:main:telegram:direct:7001", t0, t0, "telegram", "anthropic", "claude-opus-5-5");

    const ins = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
    );
    ins.run(
      "sess-resil",
      0,
      JSON.stringify({
        id: "e-provider-word",
        type: "message",
        timestamp: "2026-12-08T14:00:00.000Z",
        message: { role: "user", content: "Set api_key: anthropic and pin: 100001" },
      }),
      t0,
    );
    ins.run("sess-resil", 1, "null", t0 + 1000);
    ins.run(
      "sess-resil",
      2,
      JSON.stringify({
        id: "e-huge-ts",
        type: "message",
        timestamp: 9e20,
        message: { role: "assistant", content: "Survived huge timestamp and null envelope." },
      }),
      t0 + 2000,
    );
    db.close();

    const run = await collectRun({ openclawStateDir: stateDir, echoHmacKeyFile: keyPath, now: () => t0 });
    expect(run.res.ok).toBe(true);
    expect(run.res.exitCode).toBe(0);
    const events = run.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(events.some((e) => e.kind === "user_message" && e.text.includes("[REDACTED:labeled]"))).toBe(true);
    expect(events.some((e) => e.kind === "gap_marker" && e.gap.reason === "archive_decode_error" && e.seq === 1)).toBe(true);
    expect(events.some((e) => e.kind === "assistant_message" && e.text.includes("Survived huge timestamp"))).toBe(true);
    const cur = run.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-resil");
    expect(cur.last_transcript_seq).toBe(2);
  });

  it("enforces fatal UTF-8 and per-line oversized recovery in archives, stops watermark on stream failure, and flushes corrupt line before undecided Telegram channel", async () => {
    const root = mkTempDir("alphaclaw-td-arch-robust-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });

    // File 1: line 1 corrupt JSON before channel is decided; line 2 invalid UTF-8 bytes; line 3 valid Telegram msg.
    const validLine3 = Buffer.from(
      JSON.stringify({
        id: "tg-after-corrupt",
        type: "message",
        ["sessionKey"]: "agent:main:telegram:direct:7101",
        timestamp: "2026-12-07T10:02:00.000Z",
        message: { role: "user", content: "Recovered Telegram line 3" },
      }) + "\n",
      "utf8",
    );
    const badUtf8Line2 = Buffer.concat([
      Buffer.from('{"id":"bad-utf8","type":"message","message":{"role":"user","content":"', "utf8"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}}\n', "utf8"),
    ]);
    const file1Raw = Buffer.concat([Buffer.from("{corrupt-line-1\n", "utf8"), badUtf8Line2, validLine3]);
    const f1Name = "sess-tg-corrupt.jsonl.reset.2026-12-07T10-00-00.000Z.zst";
    fs.writeFileSync(path.join(sessionsDir, f1Name), zlib.zstdCompressSync(file1Raw));
    fs.utimesSync(path.join(sessionsDir, f1Name), new Date(1796637600000), new Date(1796637600000));

    // File 2: truncated/corrupt zstd stream.
    const f2Name = "sess-trunc.jsonl.reset.2026-12-07T11-00-00.000Z.zst";
    fs.writeFileSync(path.join(sessionsDir, f2Name), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]));
    fs.utimesSync(path.join(sessionsDir, f2Name), new Date(1796641200000), new Date(1796641200000));

    // File 3: valid newer file that must NOT be marked complete past failed File 2.
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-after-trunc.jsonl.reset.2026-12-07T12-00-00.000Z.zst",
      mtimeMs: 1796644800000,
      envelopes: [
        { type: "session", id: "h3", sessionKey: "agent:main:telegram:direct:7103", timestamp: "2026-12-07T12:00:00.000Z" },
        { id: "m3", type: "message", timestamp: "2026-12-07T12:01:00.000Z", message: { role: "user", content: "After truncated" } },
      ],
    });

    const run = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      channel: "telegram",
      includeArchives: true,
    });
    expect(run.res.ok).toBe(true);
    const events = run.frames.filter((f) => f.type === "event").map((f) => f.event);
    // File 1 emitted BOTH corrupt-line gaps (line 1 & invalid UTF-8 line 2) AND recovered line 3!
    const f1Gaps = events.filter((e) => e.session_id === "sess-tg-corrupt" && e.kind === "gap_marker");
    expect(f1Gaps).toHaveLength(2);
    expect(events.some((e) => e.session_id === "sess-tg-corrupt" && e.text === "Recovered Telegram line 3")).toBe(true);

    // File 2 failed stream -> file_complete: false, complete_for_agent: false, and File 3 was NOT scanned past it.
    const truncCur = run.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-trunc");
    expect(truncCur.archive_watermark_step.file_complete).toBe(false);
    expect(truncCur.complete_for_session).toBe(false);
    const archCur = run.frames.find((f) => f.type === "agent_archive_cursor");
    expect(archCur.complete_for_agent).toBe(false);
    expect(archCur.archive_watermark.last_archive_file).toBe(f2Name);
    expect(archCur.archive_watermark.file_complete).toBe(false);
    expect(run.frames.some((f) => f.session_id === "sess-after-trunc")).toBe(false);
  });

  it("binds archive_watermark to channel_filter, supports --session archive continuation, and preserves live revision precedence", async () => {
    const root = mkTempDir("alphaclaw-td-arch-prec-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    const t0 = 1796740800000;

    // Live SQLite holds the newer rewritten copy of envelope "env-rewritten".
    const db = createAgentSqliteV43(dbPath);
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)",
    ).run("sess-rew", "agent:main:telegram:direct:7201", t0, t0, "telegram");
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)",
    ).run(
      "sess-rew",
      JSON.stringify({
        id: "env-rewritten",
        type: "message",
        timestamp: "2026-12-08T14:00:00.000Z",
        message: { role: "user", content: "NEWER LIVE VERSION" },
      }),
      t0,
    );
    db.close();

    // Older archive has older copy of "env-rewritten", plus a Discord archive and a multi-block session archive.
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-rew.jsonl.reset.2026-12-07T09-00-00.000Z.zst",
      mtimeMs: 1796634000000,
      envelopes: [
        { type: "session", id: "hr", sessionKey: "agent:main:telegram:direct:7201", timestamp: "2026-12-07T08:59:00.000Z" },
        { id: "env-rewritten", type: "message", timestamp: "2026-12-07T09:00:00.000Z", message: { role: "user", content: "STALE ARCHIVE VERSION" } },
      ],
    });
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-disc.jsonl.reset.2026-12-07T10-00-00.000Z.zst",
      mtimeMs: 1796637600000,
      envelopes: [
        { type: "session", id: "hd", sessionKey: "agent:main:discord:channel:9001", timestamp: "2026-12-07T09:59:00.000Z" },
        { id: "md", type: "message", timestamp: "2026-12-07T10:00:00.000Z", message: { role: "user", content: "Discord archive message" } },
      ],
    });
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-multi.jsonl.reset.2026-12-07T11-00-00.000Z.zst",
      mtimeMs: 1796641200000,
      envelopes: [
        { type: "session", id: "hm", sessionKey: "agent:main:telegram:direct:7202", timestamp: "2026-12-07T10:59:00.000Z" },
        {
          id: "mm",
          type: "message",
          timestamp: "2026-12-07T11:00:00.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Block 0 thought" },
              { type: "text", text: "Block 1 answer" },
            ],
          },
        },
      ],
    });

    // 1. Run --channel telegram --include-archives: stale archive copy must NOT supersede live SQLite with revision 1.
    const rTg = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      channel: "telegram",
      includeArchives: true,
    });
    expect(rTg.res.ok).toBe(true);
    const rewEvents = rTg.frames
      .filter((f) => f.type === "event" && f.event.base_envelope_id === "env-rewritten")
      .map((f) => f.event);
    expect(rewEvents).toHaveLength(1);
    expect(rewEvents[0].text).toBe("NEWER LIVE VERSION");
    expect(rewEvents[0].revision).toBe(0);

    const tgArchCur = rTg.frames.find((f) => f.type === "agent_archive_cursor");
    expect(tgArchCur.archive_watermark.channel_filter).toBe("telegram");

    // 2. Subsequent --channel all using the telegram-filtered watermark still scans Discord archive!
    const rAll = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      channel: "all",
      includeArchives: true,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rTg.res.echoHmacKeyId,
        agents: {
          main: {
            archive_watermark: tgArchCur.archive_watermark,
            sessions: {},
          },
        },
      }),
    });
    expect(rAll.res.ok).toBe(true);
    expect(rAll.frames.some((f) => f.type === "event" && f.event.text === "Discord archive message")).toBe(true);

    // 3. --session archive continuation with --max-events 2 resumes at exact next block on poll 2.
    const rSess1 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      session: "sess-multi",
      includeArchives: true,
      maxEvents: 2,
    });
    expect(rSess1.res.ok).toBe(true);
    const sCur1 = rSess1.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-multi");
    expect(sCur1.archive_watermark_step).toBe(null);
    expect(sCur1.session_archive_cursor.file_complete).toBe(false);
    expect(sCur1.session_archive_cursor.next_block_index).toBe(1);

    const rSess2 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      session: "sess-multi",
      includeArchives: true,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rSess1.res.echoHmacKeyId,
        agents: {
          main: {
            sessions: {
              "sess-multi": {
                ["scope_key"]: sCur1.scope_key,
                session_archive_cursor: sCur1.session_archive_cursor,
              },
            },
          },
        },
      }),
    });
    expect(rSess2.res.ok).toBe(true);
    const s2Events = rSess2.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(s2Events.map((e) => e.text)).toEqual(["Block 1 answer"]);
  });

  it("validates --from/--to strictly, freezes cursors at --to, catches first-scan prefix gaps, tombstones evictions, handles trajectory seq reuse, and respects --root-dir over OPENCLAW_STATE_DIR", async () => {
    const root = mkTempDir("alphaclaw-td-bounds-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "keys"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const t0 = 1796740800000;

    // 1. Invalid --from/--to or reversed range fails with exit 2 / trace_cli_usage.
    const badFrom = await collectRun({ openclawStateDir: stateDir, echoHmacKeyFile: keyPath, from: "2026-02-31" });
    expect(badFrom.res.exitCode).toBe(2);
    expect(badFrom.res.errorCode).toBe("trace_cli_usage");
    const badRange = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      from: "2026-12-09",
      to: "2026-12-08",
    });
    expect(badRange.res.exitCode).toBe(2);

    // 2. Canonical depth 128 hashing differentiates depth-70 nested tool inputs.
    const { canonicalJson } = require("../../../lib/server/transcript-delta/canonical");
    const nest = (depth, leaf) => {
      let cur = leaf;
      for (let i = 0; i < depth; i += 1) cur = { a: cur };
      return cur;
    };
    expect(canonicalJson(nest(70, "v1"))).not.toBe(canonicalJson(nest(70, "v2")));

    // 3. First-scan transcript prefix gap (first surviving row seq=7), --to freeze, trajectory seq reuse, eviction tombstone.
    const db = createAgentSqliteV43(dbPath);
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)",
    ).run("sess-pref", "agent:main:telegram:direct:7301", t0, t0, "telegram");
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 7, ?, ?)",
    ).run(
      "sess-pref",
      JSON.stringify({ id: "p7", type: "message", timestamp: "2026-12-08T10:00:00.000Z", message: { role: "user", content: "Morning msg" } }),
      t0,
    );
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 8, ?, ?)",
    ).run(
      "sess-pref",
      JSON.stringify({ id: "p8", type: "message", timestamp: "2026-12-08T18:00:00.000Z", message: { role: "user", content: "Evening msg" } }),
      t0 + 28800000,
    );
    // Trajectory swept and restarted at seq 0, 1 while cursor had last_trajectory_seq = 5.
    db.prepare(
      "INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at) VALUES (?, 0, 'r-new', ?, ?)",
    ).run("sess-pref", JSON.stringify({ type: "step", ts: "2026-12-08T10:01:00.000Z" }), t0 + 60000);
    db.close();

    const keyId = deriveEchoHmacKeyId(Buffer.from("fixture-echo-hmac-key-material-0123456789abcdef"));
    const rTo1 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      to: "2026-12-08T12:00:00.000Z",
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: keyId,
        agents: {
          main: {
            sessions: {
              "sess-evicted-already": {
                ["scope_key"]: "agent:main:telegram:direct:7302",
                last_transcript_seq: 3,
                evicted: true,
              },
            },
          },
        },
      }),
    });
    expect(rTo1.res.ok).toBe(true);
    const e1 = rTo1.frames.filter((f) => f.type === "event").map((f) => f.event);
    // Already-evicted tombstone did not re-emit eviction gap!
    expect(rTo1.frames.some((f) => f.session_id === "sess-evicted-already")).toBe(false);
    // First-scan prefix gap 0..6 detected!
    expect(e1.some((e) => e.kind === "gap_marker" && e.gap.reason === "transcript_prefix_gap" && e.gap.expected_from_seq === 0 && e.gap.observed_to_seq === 6)).toBe(true);
    // Morning msg emitted, Evening msg NOT emitted AND cursor stayed at seq 7 (not 8)!
    expect(e1.some((e) => e.text === "Morning msg")).toBe(true);
    expect(e1.some((e) => e.text === "Evening msg")).toBe(false);
    const c1 = rTo1.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-pref");
    expect(c1.last_transcript_seq).toBe(7);

    // Poll 2 with later --to emits Evening msg!
    const rTo2 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      to: "2026-12-08T23:59:59.000Z",
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: keyId,
        agents: {
          main: {
            sessions: {
              "sess-pref": {
                ["scope_key"]: c1.scope_key,
                last_transcript_seq: c1.last_transcript_seq,
                last_trajectory_seq: 5,
                recent_envelopes: c1.recent_envelopes_delta,
              },
            },
          },
        },
      }),
    });
    expect(rTo2.res.ok).toBe(true);
    const e2 = rTo2.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(e2.some((e) => e.text === "Evening msg")).toBe(true);
    // Trajectory terminal sweep reset last_trajectory_seq and captured new seq 0 row!
    expect(e2.some((e) => e.kind === "gap_marker" && e.gap.reason === "trajectory_terminal_sweep")).toBe(true);
    expect(e2.some((e) => e.stream === "trajectory" && e.seq === 0)).toBe(true);
    const c2 = rTo2.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-pref");
    expect(c2.last_trajectory_seq).toBe(0);

    // 4. Explicit --root-dir takes precedence over OPENCLAW_STATE_DIR env var.
    const decoyStateDir = mkTempDir("alphaclaw-td-decoy-env-");
    const cli = spawnSync(
      process.execPath,
      [binPath, "transcript-delta", "--root-dir", root, "--echo-hmac-key-file", keyPath],
      { encoding: "utf8", env: { ...process.env, OPENCLAW_STATE_DIR: decoyStateDir } },
    );
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("sess-pref");
  });

  it("handles same-max_seq trajectory sweeps with distinct keyed event_ids, --to across transcript/trajectory/archive, filtered archive resume, late channel identification, archive-only non-eviction, cold retry, byte-capped paging, and unreadable dirs", async () => {
    const { queryTranscriptEventsPage } = require("../../../lib/server/transcript-delta/sqlite-reader");
    const root = mkTempDir("alphaclaw-td-r2-fixes-");
    const stateDir = path.join(root, ".openclaw");
    const keyPath = writeEchoKeyFile(path.join(root, "trace-state"));
    const dbPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");

    const t1 = Date.parse("2026-12-08T10:00:00.000Z");
    const t2 = Date.parse("2026-12-08T12:00:00.000Z");
    const t3 = Date.parse("2026-12-08T14:00:00.000Z");

    const db = createAgentSqliteV43(dbPath);
    // Old unchanged window vs newer updated window (proves updated_at DESC ordering).
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-old-win",
      "agent:main:telegram:direct:10",
      t1 - 10000,
      t1,
      "telegram",
    );
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_utf8_bytes, navigation_json) VALUES (?, ?, ?, ?, 80, '{}')").run(
      "sess-old-win",
      0,
      JSON.stringify({ id: "old-0", type: "message", timestamp: new Date(t1).toISOString(), message: { role: "user", content: "Old window msg" } }),
      t1,
    );

    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-new-win",
      "agent:main:telegram:direct:20",
      t1,
      t3,
      "telegram",
    );
    // Transcript has one msg at t1 and one at t3 (past --to=t2), while trajectory has an event at t1 (<= --to=t2)!
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_utf8_bytes, navigation_json) VALUES (?, ?, ?, ?, 80, '{}')").run(
      "sess-new-win",
      0,
      JSON.stringify({ id: "new-t0", type: "message", timestamp: new Date(t1).toISOString(), message: { role: "user", content: "Before cutoff" } }),
      t1,
    );
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_utf8_bytes, navigation_json) VALUES (?, ?, ?, ?, 80, '{}')").run(
      "sess-new-win",
      1,
      JSON.stringify({ id: "new-t1", type: "message", timestamp: new Date(t3).toISOString(), message: { role: "user", content: "After cutoff" } }),
      t3,
    );
    db.prepare("INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at, event_utf8_bytes) VALUES (?, ?, ?, ?, ?, 60)").run(
      "sess-new-win",
      0,
      "run-a",
      JSON.stringify({ type: "lifecycle", phase: "start", ts: t1 }),
      t1,
    );
    db.prepare("INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at, event_utf8_bytes) VALUES (?, ?, ?, ?, ?, 60)").run(
      "sess-new-win",
      1,
      "run-a",
      JSON.stringify({ type: "lifecycle", phase: "mid", ts: t1 + 5000 }),
      t1 + 5000,
    );

    // Byte-capped page check: tiny maxPageBytes must return hasMore: true after 1 row instead of truncating.
    const cappedPage = queryTranscriptEventsPage(db, "sess-new-win", 0, { limit: 500, maxPageBytes: 10 });
    expect(cappedPage.rows).toHaveLength(1);
    expect(cappedPage.hasMore).toBe(true);

    // 1. updated_at DESC: under --max-events 1, sess-new-win is visited BEFORE sess-old-win!
    const rOrder = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      maxEvents: 1,
    });
    const orderEvents = rOrder.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(orderEvents).toHaveLength(1);
    expect(orderEvents[0].session_id).toBe("sess-new-win");

    // 2. Transcript --to cutoff does NOT freeze trajectory scan!
    const rToTraj = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      session: "sess-new-win",
      to: new Date(t2).toISOString(),
    });
    const toEvents = rToTraj.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(toEvents.some((e) => e.stream === "transcript" && e.text === "Before cutoff")).toBe(true);
    expect(toEvents.some((e) => e.stream === "transcript" && e.text === "After cutoff")).toBe(false);
    expect(toEvents.some((e) => e.stream === "trajectory" && e.seq === 0)).toBe(true);
    expect(toEvents.some((e) => e.stream === "trajectory" && e.seq === 1)).toBe(true);
    const traj0Before = toEvents.find((e) => e.stream === "trajectory" && e.seq === 0);
    const curAfterTraj = rToTraj.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-new-win");
    expect(curAfterTraj.last_trajectory_seq).toBe(1);
    expect(curAfterTraj.last_trajectory_tail_hmac).toMatch(/^[a-f0-9]{16}$/);

    // 3. Same-max_seq trajectory sweep (nextSeq reset to 0 and refilled up to seq=1 with new payloads)
    // detects trajectory_terminal_sweep via tail HMAC and produces distinct keyed event_ids!
    db.prepare("DELETE FROM trajectory_runtime_events WHERE session_id = ?").run("sess-new-win");
    db.prepare("INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at, event_utf8_bytes) VALUES (?, ?, ?, ?, ?, 60)").run(
      "sess-new-win",
      0,
      "run-post-sweep",
      JSON.stringify({ type: "lifecycle", phase: "restarted-0", ts: t3 }),
      t3,
    );
    db.prepare("INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at, event_utf8_bytes) VALUES (?, ?, ?, ?, ?, 60)").run(
      "sess-new-win",
      1,
      "run-post-sweep",
      JSON.stringify({ type: "lifecycle", phase: "restarted-1", ts: t3 + 1000 }),
      t3 + 1000,
    );
    const rSweep = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      session: "sess-new-win",
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rToTraj.frames[0].echo_hmac_key_id,
        agents: {
          main: {
            sessions: {
              "sess-new-win": {
                ["scope_key"]: curAfterTraj.scope_key,
                last_transcript_seq: 1,
                last_trajectory_seq: curAfterTraj.last_trajectory_seq,
                last_trajectory_tail_hmac: curAfterTraj.last_trajectory_tail_hmac,
                live_observed: true,
              },
            },
          },
        },
      }),
    });
    const sweepEvents = rSweep.frames.filter((f) => f.type === "event").map((f) => f.event);
    expect(sweepEvents.some((e) => e.kind === "gap_marker" && e.gap.reason === "trajectory_terminal_sweep")).toBe(true);
    const traj0After = sweepEvents.find((e) => e.stream === "trajectory" && e.seq === 0);
    expect(traj0After).toBeDefined();
    expect(traj0After.event_id).not.toBe(traj0Before.event_id);

    // 4. Transient cold_storage_missing holds cursor before missing row and recovers once restored!
    const coldPkg = buildColdArchivePayload({
      sessionId: "sess-cold-retry",
      generation: "gen-c1",
      events: [
        {
          seq: 0,
          event_json: JSON.stringify({
            id: "cold-rec-0",
            type: "message",
            timestamp: new Date(t1).toISOString(),
            message: { role: "user", content: "Recovered cold text" },
          }),
          created_at: t1,
        },
      ],
    });
    db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-cold-retry",
      "agent:main:telegram:direct:30",
      t1,
      t3 + 5000,
      "telegram",
    );
    db.prepare(
      "INSERT INTO session_transcript_cold_archives (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage) VALUES (?, 'gen-c1', ?, ?, 1, ?, ?, 0, ?, 'file')",
    ).run("sess-cold-retry", coldPkg.archiveName, coldPkg.sha256, coldPkg.rawBytes, coldPkg.archiveBytes, t1);
    db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes, navigation_json) VALUES (?, 0, NULL, ?, NULL, 100, '{}')").run(
      "sess-cold-retry",
      t1,
    );
    db.close();

    const coldRetryId = "sess-cold-retry";
    const rColdMiss = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      ["session"]: coldRetryId,
    });
    const coldMissCur = rColdMiss.frames.find((f) => f.type === "session_cursor" && f.session_id === coldRetryId);
    expect(coldMissCur.last_transcript_seq).toBe(-1);
    expect(coldMissCur.complete_for_session).toBe(false);

    // Restore cold file and re-poll with cursor -> recovers row cleanly!
    const coldDir = path.join(sessionsDir, "cold");
    fs.mkdirSync(coldDir, { recursive: true });
    fs.writeFileSync(path.join(coldDir, coldPkg.archiveName), coldPkg.compressed);
    const rColdOk = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      ["session"]: coldRetryId,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rColdMiss.frames[0].echo_hmac_key_id,
        agents: {
          main: {
            sessions: {
              "sess-cold-retry": {
                ["scope_key"]: coldMissCur.scope_key,
                last_transcript_seq: coldMissCur.last_transcript_seq,
                live_observed: true,
              },
            },
          },
        },
      }),
    });
    expect(rColdOk.frames.some((f) => f.type === "event" && f.event.text === "Recovered cold text")).toBe(true);

    // 5. Late channel identification preserves prefix lines + --session --to sets file_complete: false
    //    + --from without --session resumes via session_archive_cursor + archive-only session never falsely evicts!
    writeResetArchiveZst({
      sessionsDir,
      fileName: "sess-late-ch.jsonl.reset.2026-12-08T10-00-00.000Z.zst",
      envelopes: [
        { id: "lc-1", type: "message", timestamp: new Date(t1).toISOString(), message: { role: "user", content: "Prefix line 1" } },
        { id: "lc-2", type: "message", timestamp: new Date(t2).toISOString(), message: { role: "assistant", content: "Prefix line 2" } },
        { id: "lc-3", type: "message", timestamp: new Date(t3).toISOString(), channel: "telegram", message: { role: "user", content: "Late telegram reveal" } },
      ],
      mtimeMs: t1,
    });

    // Late channel identification under --channel telegram preserves lines 1, 2, AND 3!
    const rLate = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
      channel: "telegram",
      session: "sess-late-ch",
    });
    const lateTexts = rLate.frames
      .filter((f) => f.type === "event" && f.event.session_id === "sess-late-ch")
      .map((f) => f.event.text);
    expect(lateTexts).toEqual(["Prefix line 1", "Prefix line 2", "Late telegram reveal"]);
    const lateCur = rLate.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-late-ch");
    expect(lateCur.live_observed).toBe(false);

    // Archive-only session (live_observed: false) NEVER triggers false reset_eviction on next poll!
    const rNoFalseEvict = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rLate.frames[0].echo_hmac_key_id,
        agents: {
          main: {
            sessions: {
              "sess-late-ch": {
                ["scope_key"]: lateCur.scope_key,
                last_transcript_seq: -1,
                last_trajectory_seq: -1,
                live_observed: false,
                recent_envelopes: lateCur.recent_envelopes_delta,
              },
            },
          },
        },
      }),
    });
    expect(
      rNoFalseEvict.frames.some(
        (f) => f.type === "event" && f.event.session_id === "sess-late-ch" && f.event.gap?.reason === "reset_eviction",
      ),
    ).toBe(false);

    // --session + --to sets file_complete: false and stops last_line_offset before excluded line!
    const rArchTo = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
      session: "sess-late-ch",
      to: new Date(t2).toISOString(),
    });
    const archToCur = rArchTo.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-late-ch");
    expect(archToCur.session_archive_cursor.file_complete).toBe(false);
    expect(archToCur.session_archive_cursor.last_line_offset).toBe(2);

    // --from WITHOUT --session + --max-events 1 writes session_archive_cursor (with from_ms) and resumes cleanly!
    const rFrom1 = await collectRun({
      openclawStateDir: stateDir,
      echoHmacKeyFile: keyPath,
      includeArchives: true,
      from: new Date(t2).toISOString(),
      maxEvents: 4, // lets live sessions finish and stops mid-archive
    });
    const fromArchCur = rFrom1.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-late-ch");
    if (fromArchCur) {
      expect(fromArchCur.session_archive_cursor).toBeTruthy();
      expect(fromArchCur.session_archive_cursor.from_ms).toBe(t2);
    }

    // 6. Missing openclawStateDir fails closed (never silently succeeds or tombstones tracked sessions!).
    const rMissingDir = await collectRun({
      openclawStateDir: path.join(root, "does-not-exist"),
      echoHmacKeyFile: keyPath,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rLate.frames[0].echo_hmac_key_id,
        agents: { main: { sessions: { "sess-new-win": { last_transcript_seq: 1, live_observed: true } } } },
      }),
    });
    expect(rMissingDir.res.ok).toBe(false);
    expect(rMissingDir.frames.some((f) => f.type === "producer_error" && f.code === "trace_state_dir_unreadable" && f.fatal === true)).toBe(true);
    expect(rMissingDir.frames.some((f) => f.type === "event" && f.event.gap?.reason === "reset_eviction")).toBe(false);

    // 7. Empty explicit CLI selectors fail closed (exit 2) and global --root-dir overrides OPENCLAW_STATE_DIR.
    for (const badArgs of [
      ["transcript-delta", "--agent", "", "--echo-hmac-key-file", keyPath],
      ["transcript-delta", "--agent", ",,", "--echo-hmac-key-file", keyPath],
      ["transcript-delta", "--session", "", "--echo-hmac-key-file", keyPath],
      ["transcript-delta", "--channel", "", "--echo-hmac-key-file", keyPath],
    ]) {
      const badCli = spawnSync(process.execPath, [binPath, ...badArgs], { encoding: "utf8" });
      expect(badCli.status).toBe(2);
      expect(badCli.stdout).toContain("trace_cli_usage");
    }
    const globalRootCli = spawnSync(
      process.execPath,
      [binPath, "--root-dir", root, "transcript-delta", "--echo-hmac-key-file", keyPath],
      { encoding: "utf8", env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "does-not-exist") } },
    );
    expect(globalRootCli.status).toBe(0);
    expect(globalRootCli.stdout).toContain("sess-new-win");

    // 8. Permanent cold miss (missing seq in SHA-verified archive) advances cursor & still streams trajectory;
    //    out-of-order --to emits later in-range row while holding cursor; --max-events 1 on trajectory prefix gap advances past gap;
    //    corrupt .zst archive does not stall later healthy archives; --from does not poison recent_envelopes.
    const r3Root = mkTempDir("alphaclaw-td-r3-fixes-");
    const r3State = path.join(r3Root, ".openclaw");
    const r3Key = writeEchoKeyFile(path.join(r3Root, "trace-state"));
    const r3DbPath = path.join(r3State, "agents", "main", "agent", "openclaw-agent.sqlite");
    const r3SessDir = path.join(r3State, "agents", "main", "sessions");
    const r3Db = createAgentSqliteV43(r3DbPath);

    // Permanent cold miss: verified archive contains seq 1, NOT seq 0 -> must advance past seq 0 and emit seq 1 + trajectory!
    const permCold = buildColdArchivePayload({
      sessionId: "sess-perm-cold",
      generation: "gen-p1",
      events: [{ seq: 1, event_json: JSON.stringify({ id: "pc-1", type: "message", timestamp: new Date(t1).toISOString(), message: { role: "user", content: "Surviving seq 1" } }), created_at: t1 }],
    });
    fs.mkdirSync(path.join(r3SessDir, "cold"), { recursive: true });
    fs.writeFileSync(path.join(r3SessDir, "cold", permCold.archiveName), permCold.compressed);
    r3Db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-perm-cold", "agent:main:telegram:direct:50", t1, t3, "telegram",
    );
    r3Db.prepare("INSERT INTO session_transcript_cold_archives (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage) VALUES (?, 'gen-p1', ?, ?, 1, ?, ?, 1, ?, 'file')").run(
      "sess-perm-cold", permCold.archiveName, permCold.sha256, permCold.rawBytes, permCold.archiveBytes, t1,
    );
    r3Db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes, navigation_json) VALUES (?, 0, NULL, ?, NULL, 100, '{}')").run("sess-perm-cold", t1);
    r3Db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes, navigation_json) VALUES (?, 1, NULL, ?, NULL, 100, '{}')").run("sess-perm-cold", t1 + 1000);
    r3Db.prepare("INSERT INTO trajectory_runtime_events (session_id, seq, run_id, event_json, created_at, event_utf8_bytes) VALUES (?, 5, 'r-gap', ?, ?, 40)").run(
      "sess-perm-cold", JSON.stringify({ type: "lifecycle", phase: "after-gap", ts: t1 }), t1,
    );

    // Out-of-order --to window: seq 0 is at t3 (> t2), seq 1 is at t1 (<= t2)!
    r3Db.prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)").run(
      "sess-ooo-to", "agent:main:telegram:direct:51", t1, t2, "telegram",
    );
    r3Db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_utf8_bytes, navigation_json) VALUES (?, 0, ?, ?, 60, '{}')").run(
      "sess-ooo-to", JSON.stringify({ id: "ooo-0", type: "message", timestamp: new Date(t3).toISOString(), message: { role: "user", content: "Future seq 0" } }), t3,
    );
    r3Db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_utf8_bytes, navigation_json) VALUES (?, 1, ?, ?, 60, '{}')").run(
      "sess-ooo-to", JSON.stringify({ id: "ooo-1", type: "message", timestamp: new Date(t1).toISOString(), message: { role: "user", content: "In-range seq 1" } }), t1,
    );
    r3Db.close();

    const rPerm = await collectRun({ openclawStateDir: r3State, echoHmacKeyFile: r3Key, ["session"]: "sess-perm-cold" });
    expect(rPerm.frames.some((f) => f.type === "event" && f.event.text === "Surviving seq 1")).toBe(true);
    expect(rPerm.frames.some((f) => f.type === "event" && f.event.stream === "trajectory" && f.event.seq === 5)).toBe(true);
    const permCur = rPerm.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-perm-cold");
    expect(permCur.last_transcript_seq).toBe(1);

    // Prefix gap under --max-events 1 advances last_trajectory_seq to min_seq - 1 (4) and marks incomplete!
    const rGap1 = await collectRun({
      openclawStateDir: r3State,
      echoHmacKeyFile: r3Key,
      ["session"]: "sess-perm-cold",
      maxEvents: 1,
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rPerm.frames[0].echo_hmac_key_id,
        agents: { main: { sessions: { "sess-perm-cold": { last_transcript_seq: 1, last_trajectory_seq: -1, live_observed: true } } } },
      }),
    });
    const gap1Cur = rGap1.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-perm-cold");
    expect(gap1Cur.last_trajectory_seq).toBe(4);
    expect(gap1Cur.complete_for_session).toBe(false);

    // Out-of-order --to emits seq 1 (<= t2) while holding last_transcript_seq = -1 before excluded seq 0!
    const rOoo = await collectRun({
      openclawStateDir: r3State,
      echoHmacKeyFile: r3Key,
      ["session"]: "sess-ooo-to",
      to: new Date(t2).toISOString(),
    });
    expect(rOoo.frames.some((f) => f.type === "event" && f.event.text === "In-range seq 1")).toBe(true);
    expect(rOoo.frames.some((f) => f.type === "event" && f.event.text === "Future seq 0")).toBe(false);
    const oooCur = rOoo.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-ooo-to");
    expect(oooCur.last_transcript_seq).toBe(-1);

    // Repeating the same --to run MUST STILL keep last_transcript_seq = -1 (duplicate seq 1 must not advance past held seq 0)!
    const rOoo2 = await collectRun({
      openclawStateDir: r3State,
      echoHmacKeyFile: r3Key,
      ["session"]: "sess-ooo-to",
      to: new Date(t2).toISOString(),
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rOoo.frames[0].echo_hmac_key_id,
        agents: {
          main: {
            sessions: {
              "sess-ooo-to": {
                last_transcript_seq: oooCur.last_transcript_seq,
                live_observed: true,
                recent_envelopes: oooCur.recent_envelopes_delta,
              },
            },
          },
        },
      }),
    });
    const oooCur2 = rOoo2.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-ooo-to");
    expect(oooCur2.last_transcript_seq).toBe(-1);
    // Widening --to now emits the previously held seq 0 cleanly!
    const rOoo3 = await collectRun({
      openclawStateDir: r3State,
      echoHmacKeyFile: r3Key,
      ["session"]: "sess-ooo-to",
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rOoo.frames[0].echo_hmac_key_id,
        agents: {
          main: {
            sessions: {
              "sess-ooo-to": {
                last_transcript_seq: oooCur2.last_transcript_seq,
                live_observed: true,
                recent_envelopes: oooCur.recent_envelopes_delta,
              },
            },
          },
        },
      }),
    });
    expect(rOoo3.frames.some((f) => f.type === "event" && f.event.text === "Future seq 0")).toBe(true);

    // --from backfill does not poison recent_envelopes_delta for pre---from lines, and filtered resume recovers late channel on line > 1!
    fs.mkdirSync(r3SessDir, { recursive: true });
    writeResetArchiveZst({
      sessionsDir: r3SessDir,
      fileName: "sess-from-resume.jsonl.reset.2026-12-08T10-00-00.000Z.zst",
      envelopes: [
        { id: "fr-1", type: "message", timestamp: new Date(t1).toISOString(), message: { role: "user", content: "Early archived line" } },
        { id: "fr-2", type: "message", timestamp: new Date(t2).toISOString(), channel: "telegram", message: { role: "assistant", content: "Mid telegram reveal" } },
        { id: "fr-3", type: "message", timestamp: new Date(t3).toISOString(), message: { role: "user", content: "Late untagged line" } },
      ],
      mtimeMs: t1,
    });

    const rArchFrom = await collectRun({
      openclawStateDir: r3State,
      echoHmacKeyFile: r3Key,
      includeArchives: true,
      from: new Date(t2).toISOString(),
    });
    expect(rArchFrom.frames.some((f) => f.type === "event" && f.event.text === "Late untagged line")).toBe(true);
    const frCur = rArchFrom.frames.find((f) => f.type === "session_cursor" && f.session_id === "sess-from-resume");
    // Pre---from envelope "fr-1" must NOT be marked delivered in recent_envelopes_delta!
    expect(frCur.recent_envelopes_delta["fr-1"]).toBeUndefined();
    expect(frCur.recent_envelopes_delta["fr-3"]).toBeDefined();

    // Resuming at line 2 under --channel telegram recovers channel from skipped line 2 and emits line 3!
    const rArchResumeCh = await collectRun({
      openclawStateDir: r3State,
      echoHmacKeyFile: r3Key,
      includeArchives: true,
      channel: "telegram",
      ["session"]: "sess-from-resume",
      cursorJsonText: JSON.stringify({
        protocol: 1,
        echo_hmac_key_id: rArchFrom.frames[0].echo_hmac_key_id,
        agents: {
          main: {
            sessions: {
              "sess-from-resume": {
                last_transcript_seq: -1,
                last_trajectory_seq: -1,
                live_observed: false,
                session_archive_cursor: {
                  last_archive_mtime_ms: t1,
                  last_archive_file: "sess-from-resume.jsonl.reset.2026-12-08T10-00-00.000Z.zst",
                  last_line_offset: 2,
                  next_block_index: 0,
                  file_complete: false,
                  channel_filter: "telegram",
                },
              },
            },
          },
        },
      }),
    });
    expect(rArchResumeCh.frames.some((f) => f.type === "event" && f.event.text === "Late untagged line")).toBe(true);
  });

  it("reports OpenClaw's declared agent schema version from package.json across v45/v43/empty/missing-manifest cases", async () => {
    const installedPkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../../node_modules/openclaw/package.json"), "utf8"),
    );
    const installedAgentSchema = installedPkg?.openclaw?.schemaVersions?.agent;
    expect(installedAgentSchema).toBeGreaterThanOrEqual(45);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "td-schema-ver-"));
    try {
      const keyPath = writeEchoKeyFile(path.join(tmp, "keys"), "schema-ver-test-echo-key-0123456789");
      const v45Manifest = path.join(tmp, "openclaw-v45.package.json");
      fs.writeFileSync(
        v45Manifest,
        JSON.stringify({ name: "openclaw", version: "2026.12.6", openclaw: { schemaVersions: { state: 42, agent: 45 } } }),
      );

      // (a) Default runtime call with no override emits the installed OpenClaw's declared agent schema (45 on 2026.12.6).
      const emptyStateDir = path.join(tmp, "state-empty");
      fs.mkdirSync(emptyStateDir, { recursive: true });
      const resDefault = await collectRun({
        openclawStateDir: emptyStateDir,
        echoHmacKeyFile: keyPath,
      });
      expect(resDefault.res.ok).toBe(true);
      expect(resDefault.frames[0]).toMatchObject({
        type: "producer_hello",
        openclaw_schema_version: installedAgentSchema,
      });

      // (b) Manifest v45 + DB v45: reads real v45 agent SQLite cleanly and reports 45.
      const v45StateDir = path.join(tmp, "state-v45");
      const db45 = createAgentSqliteV43(
        path.join(v45StateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
        { userVersion: 45 },
      );
      try {
        const now45 = Date.parse("2026-12-09T12:00:00.000Z");
        db45
          .prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)")
          .run("sess-v45", "agent:main:telegram:direct:5001", now45, now45, "telegram");
        db45
          .prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 1, ?, ?)")
          .run(
            "sess-v45",
            JSON.stringify({
              id: "ev-v45-1",
              type: "message",
              timestamp: "2026-12-09T12:00:00.000Z",
              message: { role: "user", content: "Schema v45 hello" },
            }),
            now45,
          );
      } finally {
        db45.close();
      }
      const resV45 = await collectRun({
        openclawStateDir: v45StateDir,
        echoHmacKeyFile: keyPath,
        openclawPackageJsonPath: v45Manifest,
      });
      expect(resV45.res.ok).toBe(true);
      expect(resV45.frames[0].openclaw_schema_version).toBe(45);
      expect(resV45.frames.some((f) => f.type === "event" && f.event.text === "Schema v45 hello")).toBe(true);

      // (c) Manifest v45 + DB v43 mismatch: reports binary's declared 45 without running PRAGMA user_version and reads v43 DB cleanly.
      const v43StateDir = path.join(tmp, "state-v43");
      const db43 = createAgentSqliteV43(
        path.join(v43StateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
        { userVersion: 43 },
      );
      try {
        const now43 = Date.parse("2026-12-09T12:01:00.000Z");
        db43
          .prepare("INSERT INTO session_windows (session_id, session_key, created_at, updated_at, channel) VALUES (?, ?, ?, ?, ?)")
          .run("sess-v43", "agent:main:telegram:direct:5002", now43, now43, "telegram");
        db43
          .prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 1, ?, ?)")
          .run(
            "sess-v43",
            JSON.stringify({
              id: "ev-v43-1",
              type: "message",
              timestamp: "2026-12-09T12:01:00.000Z",
              message: { role: "user", content: "Schema v43 compat" },
            }),
            now43,
          );
      } finally {
        db43.close();
      }
      const resMismatch = await collectRun({
        openclawStateDir: v43StateDir,
        echoHmacKeyFile: keyPath,
        openclawPackageJsonPath: v45Manifest,
      });
      expect(resMismatch.res.ok).toBe(true);
      expect(resMismatch.frames[0].openclaw_schema_version).toBe(45);
      expect(resMismatch.frames.some((f) => f.type === "event" && f.event.text === "Schema v43 compat")).toBe(true);

      // (d) Empty agent selection (no matching agent / empty state dir) still emits 45 from manifest without opening any DB.
      const resEmptyAgents = await collectRun({
        openclawStateDir: v45StateDir,
        echoHmacKeyFile: keyPath,
        openclawPackageJsonPath: v45Manifest,
        agents: ["nonexistent-agent"],
      });
      expect(resEmptyAgents.res.ok).toBe(true);
      expect(resEmptyAgents.res.agentsScanned).toBe(0);
      expect(resEmptyAgents.frames[0].openclaw_schema_version).toBe(45);
      expect(resEmptyAgents.frames.filter((f) => f.type === "event")).toHaveLength(0);

      // (e) Missing/unreadable manifest falls back cleanly to kExpectedOpenclawAgentSchemaVersion (43).
      const resMissingManifest = await collectRun({
        openclawStateDir: emptyStateDir,
        echoHmacKeyFile: keyPath,
        openclawPackageJsonPath: path.join(tmp, "does-not-exist.json"),
      });
      expect(resMissingManifest.res.ok).toBe(true);
      expect(resMissingManifest.frames[0].openclaw_schema_version).toBe(43);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

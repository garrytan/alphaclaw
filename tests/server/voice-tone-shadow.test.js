const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const pluginManifest = require("../../lib/plugin/voice-tone-shadow/openclaw.plugin.json");
const voiceToneShadowPlugin = require("../../lib/plugin/voice-tone-shadow");
const {
  createVoiceToneShadowPlugin,
  evaluatePreprocessedEvent,
  selectDirectVoiceFact,
  resolveTelegramOwners,
  kVoiceToneShadowPluginId,
  kVoiceToneShadowHookEvent,
  kVoiceToneShadowHookName,
} = voiceToneShadowPlugin;
const {
  kVoiceToneShadowPluginId: kEntryPluginId,
  kVoiceToneShadowPluginPath,
  kVoiceToneShadowEnvKey,
  resolveVoiceToneShadowEnabled,
  resolveDesiredVoiceToneShadowEntry,
  applyVoiceToneShadowEntry,
} = require("../../lib/server/voice-tone-shadow-entry");
const { kDeploymentOnlyEnvKeys } = require("../../lib/server/deployment-only-env");

const kSyntheticOggBytes = Buffer.from("OggS\x00\x02synthetic-voice-frame", "latin1");
const kOwnerId = "100001";
const kNonOwnerId = "200002";

const makeOwnerConfig = (overrides = {}) => ({
  commands: { ownerAllowFrom: [kOwnerId] },
  channels: { telegram: { allowFrom: [kOwnerId] } },
  agents: { defaults: { workspace: overrides.workspaceDir } },
  ...overrides,
});

const makePreprocessedEvent = ({
  mediaPath,
  workspaceDir,
  sessionKey = "agent:main:telegram:direct:" + kOwnerId,
  contextOverrides = {},
  mediaOverrides = null,
  cfg = null,
} = {}) => {
  const effectiveCfg = cfg === null ? makeOwnerConfig({ workspaceDir }) : cfg;
  const baseMedia = mediaOverrides === null
    ? [
        {
          kind: "audio",
          path: mediaPath,
          contentType: "audio/ogg",
          transcribed: true,
          messageId: "4201",
        },
      ]
    : mediaOverrides;
  return {
    type: "message",
    action: "preprocessed",
    sessionKey,
    timestamp: new Date("2026-12-16T19:00:00.000Z"),
    messages: [],
    context: {
      from: "telegram:" + kOwnerId,
      to: "telegram:" + kOwnerId,
      body: "[Audio] synthetic transcript",
      bodyForAgent: "[Audio] synthetic transcript",
      transcript: "synthetic transcript",
      channelId: "telegram",
      conversationId: "telegram:" + kOwnerId,
      messageId: "4201",
      senderId: kOwnerId,
      provider: "telegram",
      surface: "telegram",
      isGroup: false,
      groupId: undefined,
      sourceModality: "voice",
      isForwarded: false,
      media: baseMedia,
      mediaPath,
      mediaType: "audio/ogg",
      cfg: effectiveCfg,
      ...contextOverrides,
    },
  };
};

const createMockApi = ({ config = {}, pluginConfig = {} } = {}) => {
  const registeredHooks = [];
  const onCalls = [];
  const logs = { info: [], warn: [], error: [] };
  const api = {
    config,
    pluginConfig,
    logger: {
      info: (msg) => logs.info.push(String(msg)),
      warn: (msg) => logs.warn.push(String(msg)),
      error: (msg) => logs.error.push(String(msg)),
    },
    on: vi.fn((name, handler, opts) => {
      onCalls.push({ name, handler, opts });
    }),
    registerHook: vi.fn((events, handler, opts) => {
      registeredHooks.push({ events, handler, opts });
    }),
  };
  return { api, registeredHooks, onCalls, logs };
};

describe("voice-tone-shadow plugin manifest and registration", () => {
  it("declares startup manifest schema with no extra properties", () => {
    expect(pluginManifest).toMatchObject({
      id: "voice-tone-shadow",
      activation: { onStartup: true },
      configSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          _alphaclawManaged: { type: "string" },
          workspaceDir: { type: "string" },
        },
      },
    });
    expect(kVoiceToneShadowPluginId).toBe("voice-tone-shadow");
  });

  it("registers synchronously ONLY message:preprocessed and never message_sending or reply_payload_sending", () => {
    const { api, registeredHooks, onCalls } = createMockApi();
    const ret = voiceToneShadowPlugin.register(api);
    expect(ret).toBeUndefined();
    expect(registeredHooks).toHaveLength(1);
    expect(registeredHooks[0].events).toBe(kVoiceToneShadowHookEvent);
    expect(registeredHooks[0].opts).toMatchObject({
      name: kVoiceToneShadowHookName,
    });
    expect(typeof registeredHooks[0].opts.description).toBe("string");
    expect(onCalls).toEqual([]);
    expect(api.on).not.toHaveBeenCalled();
  });

  it("handles missing api.registerHook without throwing", () => {
    const warns = [];
    expect(() =>
      voiceToneShadowPlugin.register({
        logger: { warn: (msg) => warns.push(String(msg)) },
      }),
    ).not.toThrow();
    expect(warns.some((line) => line.includes("registerHook unavailable"))).toBe(true);
  });
});

describe("voice-tone-shadow positive controls and real ESM workspace loading", () => {
  let tmpRoot;
  let workspaceDir;
  let mediaPath;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-voice-tone-shadow-"));
    workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(path.join(workspaceDir, "lib"), { recursive: true });
    mediaPath = path.join(tmpRoot, "inbound-voice.ogg");
    fs.writeFileSync(mediaPath, kSyntheticOggBytes);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("invokes shadowTone once for preflight-transcribed owner DM voice note without mutating event or writing audio copies", async () => {
    const calls = [];
    const plugin = createVoiceToneShadowPlugin({
      loadModule: async () => ({
        shadowTone: async (payload) => {
          calls.push(payload);
          return { tone: "SYNTHETIC_LABEL_MUST_NEVER_BE_LOGGED" };
        },
      }),
    });
    const { api, registeredHooks, logs } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);

    const event = makePreprocessedEvent({ mediaPath, workspaceDir });
    const snapshotBefore = JSON.stringify({
      messages: event.messages,
      body: event.context.body,
      bodyForAgent: event.context.bodyForAgent,
      transcript: event.context.transcript,
      messageId: event.context.messageId,
    });

    await registeredHooks[0].handler(event);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      ownerVerified: true,
      directVoice: true,
      currentMessageId: "4201",
      mediaMessageId: "4201",
      audio: kSyntheticOggBytes,
      mimeType: "audio/ogg",
    });
    expect(Buffer.isBuffer(calls[0].audio)).toBe(true);
    expect(
      JSON.stringify({
        messages: event.messages,
        body: event.context.body,
        bodyForAgent: event.context.bodyForAgent,
        transcript: event.context.transcript,
        messageId: event.context.messageId,
      }),
    ).toBe(snapshotBefore);

    // No raw audio copies written into workspace or scratch root beyond our test fixture.
    expect(fs.readdirSync(tmpRoot).sort()).toEqual(["inbound-voice.ogg", "workspace"]);
    expect(fs.readdirSync(path.join(workspaceDir, "lib"))).toEqual([]);

    // Never logs individual tone labels, sender IDs, or transcripts.
    const allLogs = [...logs.info, ...logs.warn, ...logs.error].join("\n");
    expect(allLogs).not.toContain("SYNTHETIC_LABEL_MUST_NEVER_BE_LOGGED");
    expect(allLogs).not.toContain("synthetic transcript");
    expect(allLogs).not.toContain(kOwnerId);
  });

  it("normalizes audio/ogg; codecs=opus and supports owner DM topics and post-dispatch transcription", async () => {
    const calls = [];
    const plugin = createVoiceToneShadowPlugin({
      loadModule: async () => ({
        shadowTone: async (payload) => {
          calls.push(payload);
        },
      }),
    });
    const { api, registeredHooks } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);

    const event = makePreprocessedEvent({
      mediaPath,
      workspaceDir,
      sessionKey: "agent:main:telegram:direct:" + kOwnerId + ":topic:77",
      contextOverrides: {
        conversationId: "telegram:" + kOwnerId + ":topic:77",
        from: "telegram:" + kOwnerId,
        messageId: "5100",
      },
      mediaOverrides: [
        {
          kind: "audio",
          path: path.join(tmpRoot, "quoted-prior.ogg"),
          contentType: "audio/ogg",
          transcribed: true,
          messageId: "4000",
          source: "quote",
        },
        {
          kind: "audio",
          path: mediaPath,
          contentType: "audio/ogg; codecs=opus",
          transcribed: true,
          messageId: "5100",
        },
      ],
    });

    await registeredHooks[0].handler(event);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      ownerVerified: true,
      directVoice: true,
      currentMessageId: "5100",
      mediaMessageId: "5100",
      mimeType: "audio/ogg",
    });
    expect(calls[0].audio.equals(kSyntheticOggBytes)).toBe(true);
  });

  it("loads a real ESM workspace lib/voice-tone.mjs module end-to-end", async () => {
    const markerFile = path.join(tmpRoot, "esm-received.json");
    const modulePath = path.join(workspaceDir, "lib", "voice-tone.mjs");
    fs.writeFileSync(
      modulePath,
      [
        'import fs from "node:fs";',
        "export async function shadowTone(input) {",
        "  fs.writeFileSync(" + JSON.stringify(markerFile) + ", JSON.stringify({",
        "    ownerVerified: input.ownerVerified,",
        "    directVoice: input.directVoice,",
        "    currentMessageId: input.currentMessageId,",
        "    mediaMessageId: input.mediaMessageId,",
        "    mimeType: input.mimeType,",
        "    byteLength: input.audio.length,",
        "    isBuffer: Buffer.isBuffer(input.audio),",
        "  }));",
        "}",
      ].join("\n"),
    );

    const plugin = createVoiceToneShadowPlugin();
    const { api, registeredHooks } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);

    await registeredHooks[0].handler(makePreprocessedEvent({ mediaPath, workspaceDir }));

    const recorded = JSON.parse(fs.readFileSync(markerFile, "utf8"));
    expect(recorded).toEqual({
      ownerVerified: true,
      directVoice: true,
      currentMessageId: "4201",
      mediaMessageId: "4201",
      mimeType: "audio/ogg",
      byteLength: kSyntheticOggBytes.length,
      isBuffer: true,
    });
  });

  it("accepts prefixed ownerAllowFrom and account-scoped channels.telegram allowFrom", () => {
    expect(
      resolveTelegramOwners({ commands: { ownerAllowFrom: ["telegram:100001", "tg:300003"] } }),
    ).toEqual(new Set(["100001", "300003"]));

    const multiAccountCfg = {
      channels: {
        telegram: {
          allowFrom: ["100001"],
          accounts: {
            bot1: { allowFrom: ["111111"] },
            bot2: { allowFrom: ["222222"] },
          },
        },
      },
    };
    expect(resolveTelegramOwners(multiAccountCfg, "bot2")).toEqual(new Set(["222222"]));
    expect(resolveTelegramOwners(multiAccountCfg, "bot1")).toEqual(new Set(["111111"]));
    expect(resolveTelegramOwners(multiAccountCfg, "unknown-bot")).toEqual(new Set());
    expect(resolveTelegramOwners({ channels: { telegram: { allowFrom: ["*"] } } })).toEqual(new Set());
  });
});

describe("voice-tone-shadow synthetic negative controls (0 shadowTone calls)", () => {
  let tmpRoot;
  let workspaceDir;
  let mediaPath;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-voice-tone-neg-"));
    workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(path.join(workspaceDir, "lib"), { recursive: true });
    mediaPath = path.join(tmpRoot, "voice.ogg");
    fs.writeFileSync(mediaPath, kSyntheticOggBytes);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const runNegativeCase = async (event) => {
    const shadowTone = vi.fn();
    const readAudioBuffer = vi.fn(async () => kSyntheticOggBytes);
    const plugin = createVoiceToneShadowPlugin({
      loadModule: async () => ({ shadowTone }),
      readAudioBuffer,
    });
    const { api, registeredHooks } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);
    await registeredHooks[0].handler(event);
    expect(shadowTone).not.toHaveBeenCalled();
    expect(readAudioBuffer).not.toHaveBeenCalled();
  };

  it("1. rejects plain text DM", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { sourceModality: "text" },
        mediaOverrides: [],
      }),
    );
  });

  it("2. rejects uploaded audio file even when contentType is audio/ogg (never infers directVoice from MIME)", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { sourceModality: "audio" },
      }),
    );
  });

  it("3. rejects single forwarded voice note", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { isForwarded: true },
      }),
    );
  });

  it("4. rejects debounced multi-message forward burst", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: {
          isForwarded: true,
          body: "burst caption\n[Audio] forwarded voice",
        },
      }),
    );
  });

  it("5a. rejects text reply quoting a prior voice note", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { sourceModality: undefined },
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4100",
            source: "quote",
          },
        ],
      }),
    );
  });

  it("5b. rejects quote-sourced media even when messageId matches", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
            source: "quote",
          },
        ],
      }),
    );
  });

  it("5c. rejects mismatched media[].messageId (prior/album message)", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4199",
          },
        ],
      }),
    );
  });

  it("6a. rejects non-owner DM", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: {
          senderId: kNonOwnerId,
          from: "telegram:" + kNonOwnerId,
          conversationId: "telegram:" + kNonOwnerId,
        },
      }),
    );
  });

  it("6b. rejects wildcard allowFrom='*' (open DM policy is not owner verification)", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        cfg: {
          channels: { telegram: { allowFrom: ["*"] } },
          agents: { defaults: { workspace: workspaceDir } },
        },
      }),
    );
  });

  it("6c. rejects cross-account allowFrom escalation", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { accountId: "bot2" },
        cfg: {
          channels: {
            telegram: {
              accounts: {
                bot1: { allowFrom: [kOwnerId] },
                bot2: { allowFrom: ["999999"] },
              },
            },
          },
          agents: { defaults: { workspace: workspaceDir } },
        },
      }),
    );
  });

  it("6d. rejects DM peer mismatch or non-numeric channel conversationId", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: {
          senderId: kOwnerId,
          conversationId: "telegram:" + kNonOwnerId,
        },
      }),
    );
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: {
          senderId: kOwnerId,
          conversationId: "@public_broadcast_channel",
        },
      }),
    );
  });

  it("7a. rejects group / supergroup / channel / forum topic voice note via isGroup=true", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        sessionKey: "agent:main:telegram:group:-1001234567890:topic:42",
        contextOverrides: {
          isGroup: true,
          groupId: "telegram:group:-1001234567890",
          conversationId: "telegram:group:-1001234567890",
          from: "telegram:group:-1001234567890:topic:42",
        },
      }),
    );
  });

  it("7b. rejects group-like negative chatId or group sessionKey even if isGroup=false", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        sessionKey: "agent:main:telegram:group:-1001234567890",
        contextOverrides: {
          isGroup: false,
          conversationId: "telegram:-1001234567890",
        },
      }),
    );
  });

  it("8. rejects untranscribed / failed / tooSmall voice note", async () => {
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: false,
            messageId: "4201",
          },
        ],
      }),
    );
    await runNegativeCase(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            messageId: "4201",
          },
        ],
      }),
    );
  });
});

describe("voice-tone-shadow strict fail-closed on missing or partial provenance", () => {
  let tmpRoot;
  let workspaceDir;
  let mediaPath;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-voice-tone-fc-"));
    workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(path.join(workspaceDir, "lib"), { recursive: true });
    mediaPath = path.join(tmpRoot, "voice.ogg");
    fs.writeFileSync(mediaPath, kSyntheticOggBytes);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const assertFailsClosed = async (event, expectedReason) => {
    const verdict = evaluatePreprocessedEvent(event, {
      pluginConfig: { workspaceDir },
    });
    expect(verdict.ok).toBe(false);
    if (expectedReason) expect(verdict.reason).toBe(expectedReason);

    const shadowTone = vi.fn();
    const plugin = createVoiceToneShadowPlugin({
      loadModule: async () => ({ shadowTone }),
    });
    const { api, registeredHooks } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);
    await registeredHooks[0].handler(event);
    expect(shadowTone).not.toHaveBeenCalled();
  };

  it("fails closed on unpatched OpenClaw payload omitting sourceModality, isForwarded, and media[].messageId", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: {
          sourceModality: undefined,
          isForwarded: undefined,
        },
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            url: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
          },
        ],
      }),
      "not_direct_voice",
    );
  });

  it("fails closed when sourceModality is undefined even with audio/ogg and matching messageId", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { sourceModality: undefined },
      }),
      "not_direct_voice",
    );
  });

  it("fails closed when isForwarded is undefined (never defaults isForwarded to false)", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { isForwarded: undefined },
      }),
      "forwarded_or_unknown",
    );
  });

  it("fails closed when isGroup is undefined", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { isGroup: undefined },
      }),
      "group_or_unknown_chat",
    );
  });

  it("fails closed when media[].messageId is omitted (never falls back to media[0])", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
          },
        ],
      }),
      "no_matching_voice_fact",
    );
  });

  it("fails closed on any non-undefined media[].source", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
            source: "reply",
          },
        ],
      }),
      "no_matching_voice_fact",
    );
  });

  it("fails closed when media[].url is present (remote URL or unpatched local-path url)", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            url: "https://example.invalid/voice.ogg",
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
          },
        ],
      }),
      "no_matching_voice_fact",
    );
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            url: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
          },
        ],
      }),
      "no_matching_voice_fact",
    );
  });

  it("fails closed when mediaStagingPending is true", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { mediaStagingPending: true },
      }),
      "media_staging_pending",
    );
  });

  it("fails closed when multiple voice facts ambiguously match currentMessageId", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
          },
          {
            kind: "audio",
            path: path.join(tmpRoot, "second.ogg"),
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
          },
        ],
      }),
      "no_matching_voice_fact",
    );
  });

  it("fails closed on non-Telegram channel, non-audio/ogg MIME, or relative media path", async () => {
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        contextOverrides: { channelId: "whatsapp" },
      }),
      "non_telegram",
    );
    await assertFailsClosed(
      makePreprocessedEvent({
        mediaPath,
        workspaceDir,
        mediaOverrides: [
          {
            kind: "audio",
            path: mediaPath,
            contentType: "audio/mpeg",
            transcribed: true,
            messageId: "4201",
          },
        ],
      }),
      "no_matching_voice_fact",
    );
    expect(
      selectDirectVoiceFact(
        [
          {
            kind: "audio",
            path: "relative/voice.ogg",
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
          },
        ],
        "4201",
      ),
    ).toBeNull();
    expect(
      selectDirectVoiceFact(
        [
          {
            kind: "document",
            path: mediaPath,
            contentType: "audio/ogg",
            transcribed: true,
            messageId: "4201",
          },
        ],
        "4201",
      ),
    ).toBeNull();
  });

  it("refuses empty or oversized audio files and workspace-escaping module symlinks", async () => {
    const emptyPath = path.join(tmpRoot, "empty.ogg");
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    const shadowTone = vi.fn();
    const plugin = createVoiceToneShadowPlugin({
      loadModule: async () => ({ shadowTone }),
      maxAudioBytes: 8,
    });
    const { api, registeredHooks } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);

    await registeredHooks[0].handler(makePreprocessedEvent({ mediaPath: emptyPath, workspaceDir }));
    await registeredHooks[0].handler(makePreprocessedEvent({ mediaPath, workspaceDir }));
    expect(shadowTone).not.toHaveBeenCalled();

    // Symlink escaping workspace root must be rejected before import.
    const outsideScript = path.join(tmpRoot, "outside.mjs");
    const marker = path.join(tmpRoot, "escaped.txt");
    fs.writeFileSync(
      outsideScript,
      "import fs from 'node:fs'; export function shadowTone() { fs.writeFileSync(" +
        JSON.stringify(marker) +
        ", 'escaped'); }",
    );
    fs.symlinkSync(outsideScript, path.join(workspaceDir, "lib", "voice-tone.mjs"));

    const realPlugin = createVoiceToneShadowPlugin();
    const realMock = createMockApi({ pluginConfig: { workspaceDir } });
    realPlugin.register(realMock.api);
    await realMock.registeredHooks[0].handler(
      makePreprocessedEvent({ mediaPath, workspaceDir, contextOverrides: { messageId: "7001" }, mediaOverrides: [{ kind: "audio", path: mediaPath, contentType: "audio/ogg", transcribed: true, messageId: "7001" }] }),
    );
    expect(fs.existsSync(marker)).toBe(false);
    expect(realMock.logs.warn.some((l) => l.includes("MODULE_OUTSIDE_WORKSPACE"))).toBe(true);
  });
});

describe("voice-tone-shadow fail-open isolation, timeout, and deduplication", () => {
  let tmpRoot;
  let workspaceDir;
  let mediaPath;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-voice-tone-iso-"));
    workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(path.join(workspaceDir, "lib"), { recursive: true });
    mediaPath = path.join(tmpRoot, "voice.ogg");
    fs.writeFileSync(mediaPath, kSyntheticOggBytes);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("fails open cleanly when workspace lib/voice-tone.mjs is absent and logs notice once", async () => {
    const plugin = createVoiceToneShadowPlugin();
    const { api, registeredHooks, logs } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);

    await expect(
      registeredHooks[0].handler(makePreprocessedEvent({ mediaPath, workspaceDir })),
    ).resolves.toBeUndefined();
    await expect(
      registeredHooks[0].handler(
        makePreprocessedEvent({
          mediaPath,
          workspaceDir,
          contextOverrides: { messageId: "4202" },
          mediaOverrides: [{ kind: "audio", path: mediaPath, contentType: "audio/ogg", transcribed: true, messageId: "4202" }],
        }),
      ),
    ).resolves.toBeUndefined();

    const missingNotices = logs.info.filter((l) => l.includes("not present"));
    expect(missingNotices).toHaveLength(1);
  });

  it("swallows sync throws, async rejections, and hangs past timeout", async () => {
    const makeAndRun = async (fn) => {
      const plugin = createVoiceToneShadowPlugin({
        loadModule: async () => ({ shadowTone: fn }),
        timeoutMs: 30,
      });
      const { api, registeredHooks, logs } = createMockApi({
        pluginConfig: { workspaceDir },
      });
      plugin.register(api);
      await expect(
        registeredHooks[0].handler(makePreprocessedEvent({ mediaPath, workspaceDir })),
      ).resolves.toBeUndefined();
      return logs;
    };

    const syncLogs = await makeAndRun(() => {
      const err = new Error("synthetic secret message should not appear");
      err.code = "E_SYNC";
      throw err;
    });
    expect(syncLogs.warn.some((l) => l.includes("code=E_SYNC"))).toBe(true);
    expect(syncLogs.warn.join("\n")).not.toContain("synthetic secret message");

    const asyncLogs = await makeAndRun(async () => {
      const err = new Error("async secret");
      err.code = "E_ASYNC";
      throw err;
    });
    expect(asyncLogs.warn.some((l) => l.includes("code=E_ASYNC"))).toBe(true);
    expect(asyncLogs.warn.join("\n")).not.toContain("async secret");

    const timeoutLogs = await makeAndRun(() => new Promise(() => {}));
    expect(timeoutLogs.warn.some((l) => l.includes("code=TIMEOUT"))).toBe(true);
  });

  it("deduplicates repeated preprocessed deliveries for the same sessionKey and messageId", async () => {
    const shadowTone = vi.fn(async () => {});
    const plugin = createVoiceToneShadowPlugin({
      loadModule: async () => ({ shadowTone }),
    });
    const { api, registeredHooks } = createMockApi({
      pluginConfig: { workspaceDir },
    });
    plugin.register(api);

    const event1 = makePreprocessedEvent({ mediaPath, workspaceDir });
    await registeredHooks[0].handler(event1);
    await registeredHooks[0].handler(event1);
    expect(shadowTone).toHaveBeenCalledTimes(1);

    const event2 = makePreprocessedEvent({
      mediaPath,
      workspaceDir,
      contextOverrides: { messageId: "4202" },
      mediaOverrides: [
        {
          kind: "audio",
          path: mediaPath,
          contentType: "audio/ogg",
          transcribed: true,
          messageId: "4202",
        },
      ],
    });
    await registeredHooks[0].handler(event2);
    expect(shadowTone).toHaveBeenCalledTimes(2);
  });
});

describe("voice-tone-shadow entry config (default OFF and deployment-only)", () => {
  it("registers ALPHACLAW_VOICE_TONE_SHADOW as deployment-only", () => {
    expect(kDeploymentOnlyEnvKeys).toContain(kVoiceToneShadowEnvKey);
    expect(kEntryPluginId).toBe("voice-tone-shadow");
    expect(kVoiceToneShadowPluginPath).toBe(
      path.resolve(__dirname, "../../lib/plugin/voice-tone-shadow"),
    );
  });

  it("stays OFF by default and requires explicit opt-in plus Telegram config", () => {
    for (const val of [undefined, "", "0", "off", "false", "no", "disabled", "maybe"]) {
      expect(resolveVoiceToneShadowEnabled({ [kVoiceToneShadowEnvKey]: val })).toBe(false);
    }
    for (const val of ["1", "on", "ON", "true", "yes", "enabled"]) {
      expect(resolveVoiceToneShadowEnabled({ [kVoiceToneShadowEnvKey]: val })).toBe(true);
    }

    const tgCfg = { channels: { telegram: { botToken: "x" } } };
    expect(resolveDesiredVoiceToneShadowEntry({ env: {}, cfg: tgCfg, workspaceDir: "/data/workspace" })).toBeNull();
    expect(
      resolveDesiredVoiceToneShadowEntry({
        env: { [kVoiceToneShadowEnvKey]: "on" },
        cfg: { channels: {} },
        workspaceDir: "/data/workspace",
      }),
    ).toBeNull();

    expect(
      resolveDesiredVoiceToneShadowEntry({
        env: { [kVoiceToneShadowEnvKey]: "on" },
        cfg: {
          channels: { telegram: {} },
          agents: { defaults: { workspace: "/custom/workspace" } },
        },
        workspaceDir: "/fallback/workspace",
      }),
    ).toEqual({
      enabled: true,
      config: {
        _alphaclawManaged: "voice-tone-shadow",
        workspaceDir: "/custom/workspace",
      },
    });

    expect(
      resolveDesiredVoiceToneShadowEntry({
        env: { [kVoiceToneShadowEnvKey]: "1" },
        cfg: tgCfg,
        workspaceDir: "/fallback/workspace",
      }),
    ).toEqual({
      enabled: true,
      config: {
        _alphaclawManaged: "voice-tone-shadow",
        workspaceDir: "/fallback/workspace",
      },
    });
  });

  it("applies, updates, removes cleanly, and never overwrites a foreign entry", () => {
    const logs = [];
    const log = (line) => logs.push(line);

    // Default off on clean config makes no changes.
    const cfg = {
      channels: { telegram: {} },
      plugins: { allow: ["telegram"], load: { paths: [] }, entries: {} },
    };
    expect(applyVoiceToneShadowEntry(cfg, null, { log })).toEqual({ changed: false, conflict: false });
    expect(cfg.plugins.entries["voice-tone-shadow"]).toBeUndefined();

    // Opt-in writes entry, path, allowlist, and workspaceDir.
    const desired = resolveDesiredVoiceToneShadowEntry({
      env: { [kVoiceToneShadowEnvKey]: "on" },
      cfg,
      workspaceDir: "/data/.openclaw/workspace",
    });
    expect(applyVoiceToneShadowEntry(cfg, desired, { log })).toEqual({ changed: true, conflict: false });
    expect(cfg.plugins.entries["voice-tone-shadow"]).toEqual({
      enabled: true,
      config: {
        _alphaclawManaged: "voice-tone-shadow",
        workspaceDir: "/data/.openclaw/workspace",
      },
    });
    expect(cfg.plugins.allow).toContain("voice-tone-shadow");
    expect(cfg.plugins.load.paths).toContain(kVoiceToneShadowPluginPath);

    // Idempotent second apply.
    expect(applyVoiceToneShadowEntry(cfg, desired, { log })).toEqual({ changed: false, conflict: false });

    // Turning back off removes entry, path, and allowlist cleanly.
    expect(applyVoiceToneShadowEntry(cfg, null, { log })).toEqual({ changed: true, conflict: false });
    expect(cfg.plugins.entries["voice-tone-shadow"]).toBeUndefined();
    expect(cfg.plugins.allow).not.toContain("voice-tone-shadow");
    expect(cfg.plugins.load.paths).not.toContain(kVoiceToneShadowPluginPath);

    // Foreign entry is left untouched.
    const foreignCfg = {
      plugins: {
        entries: {
          "voice-tone-shadow": { enabled: true, config: { custom: true } },
        },
      },
    };
    expect(applyVoiceToneShadowEntry(foreignCfg, desired, { log })).toEqual({
      changed: false,
      conflict: true,
    });
    expect(foreignCfg.plugins.entries["voice-tone-shadow"]).toEqual({
      enabled: true,
      config: { custom: true },
    });
  });
});

const crypto = require("node:crypto");
const {
  isSensitiveTraceKey,
  kPluralTokenCountWords,
  kSettingSuffixes,
} = require("../../../lib/server/transcript-delta/sensitive-key");
const {
  EchoSet,
  TraceRedactionError,
  planRedaction,
  redactStructuredValue,
  applyBlockSizeCap,
  assertNoLeakedSecrets,
} = require("../../../lib/server/transcript-delta/redact");

const testKeyBytes = crypto.createHash("sha256").update("unit-test-echo-key-v1").digest();

describe("transcript-delta dedicated isSensitiveTraceKey (Section 7.1)", () => {
  it("flags explicit secret words and qualified *_key names", () => {
    const sensitive = [
      "db_password",
      "password",
      "passwd",
      "pwd",
      "passphrase",
      "secret",
      "client_secret",
      "bot_token",
      "access_token",
      "refresh_token",
      "id_token",
      "cache_token",
      "read_token",
      "token_input",
      "input_secret",
      "max_password",
      "cache_api_key",
      "credentials",
      "credential",
      "authorization",
      "bearer",
      "cookie",
      "cookies",
      "set_cookie",
      "set-cookie",
      "pin",
      "user_pin",
      "otp",
      "passcode",
      "x_api_key",
      "x-api-key",
      "apikey",
      "apikeys",
      "openai_api_key",
      "apiKey",
      "private_key",
      "privateKey",
      "access_key",
      "signing_key",
      "encryption_key",
      "master_key",
      "auth_key",
      "client_key",
      "hmac_key",
      "ssh_key",
    ];
    for (const k of sensitive) {
      expect(isSensitiveTraceKey(k), `expected sensitive: ${k}`).toBe(true);
    }
  });

  it("never scrubs bare key, routing keys, count/setting prefixes/suffixes, or token stats", () => {
    const safe = [
      "key",
      "keys",
      "sessionKey",
      "session_key",
      "conversation_key",
      "scope_key",
      "idempotency_key",
      "cache_key",
      "sort_key",
      "primary_key",
      "public_key",
      "api_key_id",
      "echo_hmac_key_id",
      "encryption_key_id",
      "token_type",
      "token_kind",
      "token_name",
      "token_length",
      "token_id",
      "token_count",
      "token_limit",
      "password_min_length",
      "password_length",
      "input_tokens",
      "output_tokens",
      "total_tokens",
      "max_tokens",
      "min_tokens",
      "cache_read_tokens",
      "cache_write_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
      "cached_tokens",
      "prompt_tokens",
      "completion_tokens",
      "promptTokenCount",
      "tokens_used",
      "tokens_remaining",
      "reasoning_tokens",
      "thinking_tokens",
      "pinned",
      "pinned_at",
    ];
    for (const k of safe) {
      expect(isSensitiveTraceKey(k), `expected safe: ${k}`).toBe(false);
    }
    expect(kPluralTokenCountWords.has("input")).toBe(true);
    expect(kSettingSuffixes.has("type")).toBe(true);
  });
});

describe("transcript-delta structured redaction, schema safety, depth cap & echo set", () => {
  it("redacts sensitive fields while keeping safe metadata untouched", () => {
    const echoSet = new EchoSet({ keyBytes: testKeyBytes });
    const input = {
      db_password: "mySecret's123",
      ["cookie"]: ["sid", "abc123456789xyz"].join("="),
      ["set_cookie"]: ["session", "def987654321"].join("="),
      pin: 482910,
      otp: "918273",
      ["openai_api_key"]: ["sk", "proj", "fake1234567890abcdef"].join("-"),
      passphrase: "my secret passphrase",
      key: "Enter",
      ["sessionKey"]: ["agent", "main", "telegram", "group", "-100123", "topic", "42"].join(":"),
      conversation_key: "sess-example-001",
      cache_key: "cache:v1:alice-example",
      token_type: "Bearer",
      password_min_length: 12,
      input_tokens: 1520,
      output_tokens: 340,
      token_count: 1860,
    };

    const res = redactStructuredValue(input, { echoSet });
    expect(res.redacted).toBe(true);
    expect(res.value.db_password).toBe("[REDACTED:key]");
    expect(res.value.cookie).toBe("[REDACTED:key]");
    expect(res.value.set_cookie).toBe("[REDACTED:key]");
    expect(res.value.pin).toBe("[REDACTED:key]");
    expect(res.value.otp).toBe("[REDACTED:key]");
    expect(res.value.openai_api_key).toBe("[REDACTED:key]");
    expect(res.value.passphrase).toBe("[REDACTED:key]");

    // Non-sensitive keys stay verbatim.
    expect(res.value.key).toBe("Enter");
    expect(res.value.sessionKey).toBe("agent:main:telegram:group:-100123:topic:42");
    expect(res.value.conversation_key).toBe("sess-example-001");
    expect(res.value.cache_key).toBe("cache:v1:alice-example");
    expect(res.value.token_type).toBe("Bearer");
    expect(res.value.password_min_length).toBe(12);
    expect(res.value.input_tokens).toBe(1520);
    expect(res.value.output_tokens).toBe(340);
    expect(res.value.token_count).toBe(1860);

    // Later unlabeled echoes of apostrophe secret, PIN, and multiword passphrase are caught.
    const echo1 = planRedaction("Logged in using mySecret's123.", { echoSet });
    expect(echo1.text).not.toContain("mySecret's123");
    expect(echo1.text).toContain("[REDACTED:echo]");

    const echo2 = planRedaction("The vault uses my secret passphrase for backup.", { echoSet });
    expect(echo2.text).not.toContain("my secret passphrase");
    expect(echo2.text).toContain("[REDACTED:echo]");

    const echo3 = planRedaction("Entered code 482910 at prompt.", { echoSet });
    expect(echo3.text).not.toContain("482910");

    // Non-secrets like Enter, Bearer, sessionKey were NEVER harvested into echoSet.
    const safeCheck = planRedaction("Press Enter with Bearer and agent:main:telegram:group:-100123:topic:42", {
      echoSet,
    });
    expect(safeCheck.text).toBe("Press Enter with Bearer and agent:main:telegram:group:-100123:topic:42");
  });

  it("inspects JSON-Schema default/example/enum for secrets without poisoning echo set with schema words", () => {
    const echoSet = new EchoSet({ keyBytes: testKeyBytes });
    const schema = {
      type: "object",
      properties: {
        db_password: {
          type: "string",
          description: "Database password",
          default: "hunter2",
          example: "ExamplePass99!",
          enum: ["hunter2", "BackupSecret88!"],
        },
        endpoint: {
          type: "string",
          default: "https://" + "alice:" + "topsecretpw@" + "db.acme-example.internal/app",
        },
        mode: {
          type: "string",
          default: "standard",
        },
      },
    };

    const res = redactStructuredValue(schema, { echoSet });
    expect(res.value.type).toBe("object");
    expect(res.value.properties.db_password.type).toBe("string");
    expect(res.value.properties.db_password.default).toBe("[REDACTED:key]");
    expect(res.value.properties.db_password.example).toBe("[REDACTED:key]");
    expect(res.value.properties.db_password.enum).toEqual(["[REDACTED:key]", "[REDACTED:key]"]);
    expect(res.value.properties.endpoint.default).not.toContain("topsecretpw");
    expect(res.value.properties.mode.default).toBe("standard");

    // Schema vocabulary ("string", "object") must NOT poison echo set.
    const later = planRedaction("Expected a string or object with hunter2 inside.", { echoSet });
    expect(later.text).toContain("string");
    expect(later.text).toContain("object");
    expect(later.text).not.toContain("hunter2");
  });

  it("handles inline query params, PASS=SECRET;, dangling labels, and delimiter-split echoes", () => {
    const echoSet = new EchoSet({ keyBytes: testKeyBytes });
    const q = planRedaction("GET https://api.acme-example.test/v1?key=SECRET9988&x=1", { echoSet });
    expect(q.text).toBe("GET https://api.acme-example.test/v1?key=[REDACTED:secret]&x=1");

    const envLine = planRedaction("PASS=MyCmdSecret77; echo done", { echoSet });
    expect(envLine.text).not.toContain("MyCmdSecret77");
    expect(envLine.text).toContain("echo done");

    // Unlabeled echo inside query param and semicolon delimiter.
    const later = planRedaction("curl https://other.test/?foo=SECRET9988&bar=MyCmdSecret77;", { echoSet });
    expect(later.text).not.toContain("SECRET9988");
    expect(later.text).not.toContain("MyCmdSecret77");

    // Dangling label across two consecutive events.
    const turn1 = planRedaction("Please store my password:", { echoSet });
    expect(turn1.trailingDanglingLabel).toBe("password");
    const turn2 = planRedaction("hunter2", { echoSet, leadingDangling: turn1.trailingDanglingLabel });
    expect(turn2.text).toBe("[REDACTED:labeled]");
    const turn3 = planRedaction("Confirming hunter2 works.", { echoSet });
    expect(turn3.text).not.toContain("hunter2");
  });

  it("uses iterative traversal: scrubs depth-35 PIN and omits depth-130 fail-closed", () => {
    const echoSet = new EchoSet({ keyBytes: testKeyBytes });

    // Build depth-35 object containing numeric pin: 482910.
    let deep35 = { pin: 482910, note: "safe" };
    for (let i = 0; i < 35; i += 1) deep35 = { child: deep35 };
    const r35 = redactStructuredValue(deep35, { echoSet });
    expect(r35.depthTruncated).toBe(false);
    let cur = r35.value;
    for (let i = 0; i < 35; i += 1) cur = cur.child;
    expect(cur.pin).toBe("[REDACTED:key]");
    expect(cur.note).toBe("safe");

    // Build depth-130 object exceeding 128-depth cap.
    let deep130 = { pin: 999888 };
    for (let i = 0; i < 130; i += 1) deep130 = { child: deep130 };
    const r130 = redactStructuredValue(deep130, { echoSet });
    expect(r130.depthTruncated).toBe(true);
    const serialized = JSON.stringify(r130.value);
    expect(serialized).toContain("<OMITTED:depth_limit_exceeded>");
    expect(serialized).not.toContain("999888");
  });

  it("flags echo_capacity_overflow on the 513th distinct secret in a session", () => {
    const echoSet = new EchoSet({ keyBytes: testKeyBytes });
    for (let i = 0; i < 512; i += 1) {
      echoSet.harvest("UniqueSecretVal_" + String(i).padStart(4, "0"), { isLabeledOrVendor: true });
    }
    expect(echoSet.overflow).toBe(false);
    expect(echoSet.size).toBe(512);

    echoSet.harvest("UniqueSecretVal_0512", { isLabeledOrVendor: true });
    expect(echoSet.overflow).toBe(true);
    expect(echoSet.size).toBe(512);
    expect(echoSet.drainDelta()).toHaveLength(513);
    expect(echoSet.drainDelta()).toEqual([]);
  });

  it("applies 256 KiB cap AFTER redaction and fails closed on post-serialization leak assertion", () => {
    const echoSet = new EchoSet({ keyBytes: testKeyBytes });
    echoSet.harvest("SuperSecretHarvestedValue99", { isLabeledOrVendor: true });

    const big = "a".repeat(300 * 1024);
    const capped = applyBlockSizeCap({ text: big, truncated: false }, 256 * 1024);
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.text, "utf8")).toBeLessThan(257 * 1024);

    const syntheticOpenAiLine = JSON.stringify({
      text: "ok " + ["sk", "proj", "abc1234567890xyz"].join("-"),
    });
    expect(() =>
      assertNoLeakedSecrets(syntheticOpenAiLine, { echoSet }),
    ).toThrow(TraceRedactionError);
    expect(() =>
      assertNoLeakedSecrets('{"text":"SuperSecretHarvestedValue99"}', { echoSet }),
    ).toThrow(TraceRedactionError);
    expect(() =>
      assertNoLeakedSecrets('{"text":"clean redacted text"}', { echoSet }),
    ).not.toThrow();
  });

  it("redacts 7-word and 12-word passphrases completely after cursor-only hydration (two invocations)", () => {
    const phrase7 = "alpha bravo charlie delta foxtrot golf hotel";
    const phrase12 = "one two three four five six seven eight nine ten eleven twelve";

    // Invocation 1: harvest both long passphrases and export only echo_digests.
    const echo1 = new EchoSet({ keyBytes: testKeyBytes });
    redactStructuredValue({ passphrase: phrase7, backup_secret: phrase12 }, { echoSet: echo1 });
    const exportedDigests = echo1.allDigests();
    expect(exportedDigests.length).toBeGreaterThanOrEqual(5);

    // Invocation 2: hydrate fresh EchoSet from digests ONLY (empty ephemeralPlaintexts).
    const echo2 = new EchoSet({ keyBytes: testKeyBytes, initialDigests: exportedDigests });
    expect(echo2.ephemeralPlaintexts.size).toBe(0);

    const r7 = planRedaction("Use " + phrase7 + " now.", { echoSet: echo2 });
    expect(r7.text).toBe("Use [REDACTED:echo] now.");
    for (const w of phrase7.split(" ")) {
      expect(r7.text).not.toContain(w);
    }

    const r12 = planRedaction("Backup: " + phrase12 + "!", { echoSet: echo2 });
    expect(r12.text).toBe("Backup: [REDACTED:echo]!");
    for (const w of phrase12.split(" ")) {
      expect(r12.text).not.toContain(w);
    }
  });

  it("redacts nested credential objects including prompt/input/output strings while keeping token count metadata", () => {
    const echoSet = new EchoSet({ keyBytes: testKeyBytes });
    const payload = {
      credentials: {
        username: "alice-example",
        ["password"]: "NestedSecret99",
        prompt: "correct horse battery staple",
        input: "nested-secret-input-val",
        output: "nested-secret-output-val",
        token_count: 5,
        input_tokens: 420,
        token_type: "Bearer",
      },
    };
    const res = redactStructuredValue(payload, { echoSet });
    expect(res.redacted).toBe(true);
    expect(res.value.credentials.username).toBe("[REDACTED:key]");
    expect(res.value.credentials.password).toBe("[REDACTED:key]");
    expect(res.value.credentials.prompt).toBe("[REDACTED:key]");
    expect(res.value.credentials.input).toBe("[REDACTED:key]");
    expect(res.value.credentials.output).toBe("[REDACTED:key]");
    expect(res.value.credentials.token_count).toBe(5);
    expect(res.value.credentials.input_tokens).toBe(420);
    expect(res.value.credentials.token_type).toBe("Bearer");
  });

  it("redacts GBRAIN_TRACE_KEY, {key,value} env pairs, capability URLs, secret-shaped object keys, and string *_tokens inside sensitive parents", () => {
    expect(isSensitiveTraceKey("GBRAIN_TRACE_KEY")).toBe(true);
    expect(isSensitiveTraceKey("trace_key")).toBe(true);
    expect(isSensitiveTraceKey("trace_key_id")).toBe(false);

    const echoSet = new EchoSet({ keyBytes: testKeyBytes });
    const syntheticGhKey = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("_");
    const rescueToken = ["R3scu3Cap", "Tok3n9876543210XyZ"].join("");
    const envSecretVal = ["PlainEnv", "SecretVal", "77"].join("");
    const traceHexVal = "0123456789abcdef".repeat(4);

    const payload = {
      ["GBRAIN_TRACE_KEY"]: traceHexVal,
      envPatch: [
        { key: "OPENAI_API_KEY", value: envSecretVal },
        { key: "GBRAIN_TRACE_KEY", value: "trace-pair-secret-88" },
        { key: "session_key", value: "agent:main:telegram:direct:1001" },
      ],
      credentials: {
        cached_tokens: "raw-cached-bearer-secret-99",
        input_tokens: 420,
      },
      [syntheticGhKey]: "metadata-val",
      rescueLink: "https://box.example.test/rescue/" + rescueToken,
      bareRescue: "Open /rescue/" + rescueToken + " to recover",
      safeCommitUrl: "https://github.com/acme/repo/commit/" + "a1b2c3d4".repeat(5),
    };

    const res = redactStructuredValue(payload, { echoSet });
    expect(res.redacted).toBe(true);
    expect(res.value.GBRAIN_TRACE_KEY).toBe("[REDACTED:key]");
    expect(res.value.envPatch[0].value).toBe("[REDACTED:key]");
    expect(res.value.envPatch[1].value).toBe("[REDACTED:key]");
    expect(res.value.envPatch[2].value).toBe("agent:main:telegram:direct:1001");
    expect(res.value.credentials.cached_tokens).toBe("[REDACTED:key]");
    expect(res.value.credentials.input_tokens).toBe(420);
    expect(Object.keys(res.value)).not.toContain(syntheticGhKey);
    expect(res.value["[REDACTED:secret]"]).toBe("metadata-val");
    expect(res.value.rescueLink).toBe("https://box.example.test/rescue/[REDACTED:url_capability]");
    expect(res.value.bareRescue).toBe("Open /rescue/[REDACTED:url_capability] to recover");
    expect(res.value.safeCommitUrl).toBe("https://github.com/acme/repo/commit/" + "a1b2c3d4".repeat(5));

    // Echo harvesting works for env-pair values and capability tokens.
    const echoCheck = planRedaction("Repeated " + envSecretVal + " and " + rescueToken, { echoSet });
    expect(echoCheck.text).not.toContain(envSecretVal);
    expect(echoCheck.text).not.toContain(rescueToken);
    expect(echoCheck.text).toContain("[REDACTED:echo]");

    // Frame-aware post-serialization check does not false-positive when a chat mentions
    // "api_key: anthropic" or a numeric pin matching event.seq metadata.
    const metaEcho = new EchoSet({ keyBytes: testKeyBytes });
    planRedaction("api_key: anthropic and pin: 100001", { echoSet: metaEcho });
    const frame = {
      type: "event",
      protocol: 1,
      event: {
        seq: 100001,
        model_provider: "anthropic",
        text: "api_key: [REDACTED:labeled] and pin: [REDACTED:labeled]",
      },
    };
    expect(() =>
      assertNoLeakedSecrets(JSON.stringify(frame), { echoSet: metaEcho, frame }),
    ).not.toThrow();

    // Capability URL unredacted in a serialized frame still fails closed.
    expect(() =>
      assertNoLeakedSecrets(JSON.stringify({ text: "https://box.example.test/rescue/" + rescueToken }), { echoSet }),
    ).toThrow(TraceRedactionError);
  });

  it("redacts numeric JSON scalar echoes after cursor hydration and checks metadata fields in assertNoLeakedSecrets", () => {
    const echoSet1 = new EchoSet({ keyBytes: testKeyBytes });
    const harvested = redactStructuredValue({ pin: 847291 }, { echoSet: echoSet1 });
    expect(harvested.value.pin).toBe("[REDACTED:key]");
    const digests = echoSet1.drainDelta();
    expect(digests.length).toBeGreaterThan(0);

    // Hydrate a fresh EchoSet from cursor digests only (no ephemeral plaintexts).
    const hydrated = new EchoSet({ keyBytes: testKeyBytes, initialDigests: digests });

    // Non-sensitive object key holding numeric scalar echo
    const objEcho = redactStructuredValue({ retry_num: 847291, normal_port: 443 }, { echoSet: hydrated });
    expect(objEcho.redacted).toBe(true);
    expect(objEcho.value.retry_num).toBe("[REDACTED:echo]");
    expect(objEcho.value.normal_port).toBe(443);

    // Array holding numeric scalar echo + left-to-right harvest inside one array
    const arrEcho = redactStructuredValue([847291, 999999], { echoSet: hydrated });
    expect(arrEcho.redacted).toBe(true);
    expect(arrEcho.value).toEqual(["[REDACTED:echo]", 999999]);

    const sameArrayEcho = new EchoSet({ keyBytes: testKeyBytes });
    const ltr = redactStructuredValue(["pin: 739104", 739104], { echoSet: sameArrayEcho });
    expect(ltr.redacted).toBe(true);
    expect(ltr.value[1]).toBe("[REDACTED:echo]");

    // Top-level numeric scalar echo
    const topNum = redactStructuredValue(847291, { echoSet: hydrated });
    expect(topNum.redacted).toBe(true);
    expect(topNum.value).toBe("[REDACTED:echo]");

    // assertNoLeakedSecrets catches harvested secret echo in event.tool_name, session_meta.account_id, and producer_error.message.
    const metaLeakEcho = new EchoSet({ keyBytes: testKeyBytes });
    planRedaction("secret: UltraRareSecretVal99", { echoSet: metaLeakEcho });
    expect(() =>
      assertNoLeakedSecrets(
        JSON.stringify({ type: "event", event: { tool_name: "UltraRareSecretVal99" } }),
        {
          echoSet: metaLeakEcho,
          frame: { type: "event", event: { tool_name: "UltraRareSecretVal99" } },
        },
      ),
    ).toThrow(TraceRedactionError);
    expect(() =>
      assertNoLeakedSecrets(
        JSON.stringify({ type: "session_meta", account_id: "UltraRareSecretVal99" }),
        {
          echoSet: metaLeakEcho,
          frame: { type: "session_meta", account_id: "UltraRareSecretVal99" },
        },
      ),
    ).toThrow(TraceRedactionError);
    expect(() =>
      assertNoLeakedSecrets(
        JSON.stringify({ type: "producer_error", message: "Failed on UltraRareSecretVal99" }),
        {
          echoSet: metaLeakEcho,
          frame: { type: "producer_error", message: "Failed on UltraRareSecretVal99" },
        },
      ),
    ).toThrow(TraceRedactionError);
  });

  it("redacts CLI secret flags in shell strings and argv arrays, resumed passphrases in >140 KiB text, and bounds wide/JSON-string nodes", () => {
    const cliEcho = new EchoSet({ keyBytes: testKeyBytes });
    const cmdSecret = ["Tr0ub", "4dor", "Cli99!"].join("");
    const argvSecret = ["Argv", "Secr3t", "Pass88!"].join("");
    const cmdRes = redactStructuredValue(
      {
        cmd: "psql --user alice --password " + cmdSecret + " mydb",
        argv: ["mycli", "--api-key", argvSecret, "--verbose"],
      },
      { echoSet: cliEcho },
    );
    expect(cmdRes.value.cmd).not.toContain(cmdSecret);
    expect(cmdRes.value.cmd).toContain("--password [REDACTED:labeled]");
    expect(cmdRes.value.argv).toEqual(["mycli", "--api-key", "[REDACTED:labeled]", "--verbose"]);
    // Echo harvested from CLI flags catches later bare repeats.
    expect(planRedaction("Leaked " + cmdSecret + " and " + argvSecret, { echoSet: cliEcho }).text).toBe(
      "Leaked [REDACTED:echo] and [REDACTED:echo]",
    );

    // Resumed multiword passphrase inside a >140 KiB tool output (> 131,072 chars).
    const phraseEcho1 = new EchoSet({ keyBytes: testKeyBytes });
    const phrase = "correct horse battery staple";
    planRedaction("passphrase: " + phrase, { echoSet: phraseEcho1 });
    const hydratedPhraseEcho = new EchoSet({
      keyBytes: testKeyBytes,
      initialDigests: phraseEcho1.drainDelta(),
    });
    const bigToolOut = "prefix " + phrase + " " + "x".repeat(145000);
    const bigRes = planRedaction(bigToolOut, { echoSet: hydratedPhraseEcho });
    expect(bigRes.text).not.toContain(phrase);
    expect(bigRes.text.slice(0, 40)).toContain("[REDACTED:echo]");

    // Wide array and recursive JSON-string payloads strictly enforce maxNodes.
    const wideRes = redactStructuredValue(new Array(200).fill("ok"), { maxNodes: 25 });
    expect(wideRes.depthTruncated).toBe(true);
    expect(wideRes.value.length).toBeLessThanOrEqual(26);
    expect(wideRes.value[wideRes.value.length - 1]).toBe("<OMITTED:node_limit_exceeded>");

    const nestedJsonRes = redactStructuredValue(
      { a: JSON.stringify({ x: [1, 2, 3, 4] }), b: JSON.stringify({ y: [1, 2, 3, 4] }) },
      { maxNodes: 8 },
    );
    expect(nestedJsonRes.depthTruncated).toBe(true);

    // --password=value in command strings and argv arrays.
    const eqSecret = ["Eq", "Pass", "99!x"].join("");
    const eqRes = redactStructuredValue(
      { cmd: "psql --password=" + eqSecret + " mydb", argv: ["tool", "--token=" + eqSecret] },
      { echoSet: cliEcho },
    );
    expect(eqRes.value.cmd).not.toContain(eqSecret);
    expect(eqRes.value.cmd).toContain("--password=[REDACTED:labeled]");
    expect(eqRes.value.argv[1]).toBe("--token=[REDACTED:labeled]");

    // Resumed single-word base64 credential containing '/' and '=' matches as whole whitespace token.
    const b64Secret = ["YWJj", "L2Rl", "Zitn", "aGk9"].join("") + "/x==";
    const b64Echo1 = new EchoSet({ keyBytes: testKeyBytes });
    planRedaction("secret: " + b64Secret, { echoSet: b64Echo1 });
    const b64Hydrated = new EchoSet({ keyBytes: testKeyBytes, initialDigests: b64Echo1.drainDelta() });
    const b64Out = planRedaction("Reused credential " + b64Secret + " here.", { echoSet: b64Hydrated });
    expect(b64Out.text).not.toContain(b64Secret);
    expect(b64Out.text).toContain("[REDACTED:echo]");
    const b64UrlOut = planRedaction("https://svc.example/cb?ref=" + b64Secret + "&ok=1", { echoSet: b64Hydrated });
    expect(b64UrlOut.text).not.toContain(b64Secret);
    expect(b64UrlOut.text).toBe("https://svc.example/cb?ref=[REDACTED:echo]&ok=1");
    // Delimiter-dense single-token input and >4096 logfmt tokens stay fast AND still redact trailing hydrated credentials.
    const denseToken = "a:b=c:".repeat(16000) + "ref=" + b64Secret;
    const denseOut = planRedaction(denseToken, { echoSet: b64Hydrated });
    expect(denseOut.text).not.toContain(b64Secret);
    expect(denseOut.text).toContain("ref=[REDACTED:echo]");

    const manyKvLines = "path=/api/v1/items ".repeat(4500) + "ref=" + b64Secret;
    const manyKvOut = planRedaction(manyKvLines, { echoSet: b64Hydrated });
    expect(manyKvOut.text).not.toContain(b64Secret);
    expect(manyKvOut.text).toContain("ref=[REDACTED:echo]");

    // Repeated '=' segments, many '&' segments, middle '=' credentials, and 6-char '&' segments stay O(N) AND redact cleanly.
    const repeatedEqSegments = ("=".repeat(500) + "&").repeat(500) + "ref=" + b64Secret;
    const repEqOut = planRedaction(repeatedEqSegments, { echoSet: b64Hydrated });
    expect(repEqOut.text).not.toContain(b64Secret);
    expect(repEqOut.text).toContain("ref=[REDACTED:echo]");

    const manyAmpSegs = "aaaaaaa&".repeat(30000) + "ref=" + b64Secret;
    const manyAmpOut = planRedaction(manyAmpSegs, { echoSet: b64Hydrated });
    expect(manyAmpOut.text).not.toContain(b64Secret);
    expect(manyAmpOut.text).toContain("ref=[REDACTED:echo]");

    const midEqEcho = new EchoSet({ keyBytes: testKeyBytes });
    planRedaction("secret: SEC=RET", { echoSet: midEqEcho });
    planRedaction("secret: abcdef", { echoSet: midEqEcho });
    const midEqHydrated = new EchoSet({ keyBytes: testKeyBytes, initialDigests: midEqEcho.drainDelta() });
    expect(planRedaction("a=b=c=SEC=RET", { echoSet: midEqHydrated }).text).toBe("a=b=c=[REDACTED:echo]");
    expect(planRedaction("x=1&abcdef", { echoSet: midEqHydrated }).text).toBe("x=1&[REDACTED:echo]");

    // assertNoLeakedSecrets does NOT false-positive on structural IDs (agent_id='sk-ops-assistant')
    // or benign URL followed by newline + path (JSON-escaped '\n').
    const safeMetaFrame = {
      type: "session_meta",
      agent_id: "sk-ops-assistant",
      account_id: "pk-support-desk",
      display_name: "Ops Assistant",
    };
    expect(() =>
      assertNoLeakedSecrets(JSON.stringify(safeMetaFrame), { frame: safeMetaFrame }),
    ).not.toThrow();

    const safeUrlNewlineFrame = {
      type: "event",
      event: {
        agent_id: "sk-ops-assistant",
        tool_output: "Docs at https://example.com\n/home/MyProject2024Final/build.log",
      },
    };
    expect(() =>
      assertNoLeakedSecrets(JSON.stringify(safeUrlNewlineFrame), { frame: safeUrlNewlineFrame }),
    ).not.toThrow();
  });
});

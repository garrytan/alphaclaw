#!/usr/bin/env node
// Standalone CLI for GBrain Agent Relay v2 Peer Mailbox (relay-v2-mailbox-1).
// 100% generic peer client using Node 24 built-ins via lib/server/relay/peer-mailbox.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const {
  generateEd25519Keypair,
  generateX25519Keypair,
  readPrivateKeyFile,
  writePrivateKeyFile,
  exportRawPublicKeyB64Url,
  signX25519KeyBinding,
  verifyX25519KeyBinding,
  openPeerMailboxStateStore,
  createPeerMailboxClient,
} = require("../lib/server/relay/peer-mailbox");

const kCommands = [
  "keygen-ed25519",
  "keygen-x25519",
  "sign-keybind",
  "verify-keybind",
  "send",
  "reply",
  "poll",
  "ack",
  "status",
  "watch",
];

const usage = (msg) => {
  if (msg) process.stderr.write(`error: ${msg}\n`);
  process.stderr.write(
    `usage: node scripts/peer-mailbox-client.mjs <${kCommands.join("|")}> [options]\n`,
  );
  process.exit(2);
};

const parseJsonArg = (raw, label) => {
  if (raw === undefined || raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    usage(`Invalid JSON for ${label}: ${err.message}`);
  }
};

const loadPeersMap = (peersFile) => {
  if (!peersFile) return {};
  const raw = fs.readFileSync(peersFile, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--peers-file must contain a JSON object keyed by principal_id");
  }
  return parsed;
};

const buildClient = (values) => {
  const baseUrl = values["relay-url"] || process.env.RELAY_V2_URL;
  const principalId = values.principal || process.env.RELAY_V2_PRINCIPAL;
  if (!baseUrl) usage("--relay-url is required");
  if (!principalId) usage("--principal is required");

  const enforceMode = !values["allow-loose-key-mode"];
  const edKeyFile = values["ed25519-key-file"] || process.env.RELAY_V2_ED25519_KEY_FILE;

  let auth;
  if (values["bearer-token-file"]) {
    const tokenPath = path.resolve(values["bearer-token-file"]);
    if (enforceMode && process.platform !== "win32") {
      const st = fs.statSync(tokenPath);
      if ((st.mode & 0o077) !== 0) {
        throw new Error(`Bearer token file ${tokenPath} must not be group/world readable (expected 0600)`);
      }
    }
    const bearerToken = fs.readFileSync(tokenPath, "utf8").trim();
    if (!bearerToken) {
      usage("--bearer-token-file is empty");
    }
    const ed25519PrivateKey = edKeyFile
      ? readPrivateKeyFile(edKeyFile, "ed25519", { enforceMode })
      : null;
    auth = { mode: "bearer", bearerToken, ...(ed25519PrivateKey ? { ed25519PrivateKey } : {}) };
  } else {
    const grantId = values["grant-id"] || process.env.RELAY_V2_GRANT_ID;
    if (!grantId || !edKeyFile) {
      usage("--grant-id and --ed25519-key-file (or --bearer-token-file) are required");
    }
    const privateKey = readPrivateKeyFile(edKeyFile, "ed25519", { enforceMode });
    auth = { mode: "ed25519", grantId, privateKey };
  }

  const x25519PrivateKey = values["x25519-key-file"]
    ? readPrivateKeyFile(values["x25519-key-file"], "x25519", {
        enforceMode: !values["allow-loose-key-mode"],
      })
    : null;

  const stateStore = values["state-db"]
    ? openPeerMailboxStateStore({ dbPath: path.resolve(values["state-db"]) })
    : null;

  const client = createPeerMailboxClient({
    baseUrl,
    audience: values.audience || baseUrl,
    principalId,
    auth,
    x25519PrivateKey,
    requireE2ee: Boolean(values["require-e2ee"]),
    peers: loadPeersMap(values["peers-file"]),
    stateStore,
  });

  return { client, stateStore };
};

const main = async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || !kCommands.includes(command)) {
    usage(command ? `unknown command: ${command}` : "missing command");
  }

  const kCliOptions = {
      "out-key-file": { type: "string" },
      "relay-url": { type: "string" },
      audience: { type: "string" },
      principal: { type: "string" },
      "grant-id": { type: "string" },
      "ed25519-key-file": { type: "string" },
      "x25519-key-file": { type: "string" },
      "bearer-token-file": { type: "string" },
      "peers-file": { type: "string" },
      "state-db": { type: "string" },
      "require-e2ee": { type: "boolean", default: false },
      "allow-loose-key-mode": { type: "boolean", default: false },
      to: { type: "string" },
      from: { type: "string" },
      thread: { type: "string" },
      "message-id": { type: "string" },
      "in-reply-to": { type: "string" },
      "lease-id": { type: "string" },
      "idempotency-key": { type: "string" },
      "logical-key": { type: "string" },
      mode: { type: "string" },
      text: { type: "string" },
      "body-json": { type: "string" },
      "metadata-json": { type: "string" },
      "after-seq": { type: "string" },
      "last-event-id": { type: "string" },
      limit: { type: "string" },
      "lease-ms": { type: "string" },
      "wait-ms": { type: "string" },
      "x25519-pubkey": { type: "string" },
      "ed25519-pubkey": { type: "string" },
      signature: { type: "string" },
    };

  const normalizedArgs = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--") {
      normalizedArgs.push(...rest.slice(i));
      break;
    }
    if (arg.startsWith("--") && !arg.includes("=")) {
      const optName = arg.slice(2);
      if (Object.hasOwn(kCliOptions, optName) && kCliOptions[optName]?.type === "string" && i + 1 < rest.length) {
        const nextArg = rest[i + 1];
        const nextIsFlagOrTerminator =
          nextArg === "--" ||
          (nextArg.startsWith("--") && Object.hasOwn(kCliOptions, nextArg.slice(2).split("=")[0]));
        if (nextArg.startsWith("-") && !nextIsFlagOrTerminator) {
          normalizedArgs.push(`${arg}=${nextArg}`);
          i += 1;
          continue;
        }
      }
    }
    normalizedArgs.push(arg);
  }

  const { values } = parseArgs({
    args: normalizedArgs,
    options: kCliOptions,
    strict: true,
  });

  if (command === "keygen-ed25519" || command === "keygen-x25519") {
    const outFile = values["out-key-file"];
    if (!outFile) usage("--out-key-file is required");
    const kp = command === "keygen-ed25519" ? generateEd25519Keypair() : generateX25519Keypair();
    writePrivateKeyFile(path.resolve(outFile), kp.privateKeyPem);
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        type: command === "keygen-ed25519" ? "ed25519" : "x25519",
        key_file: path.resolve(outFile),
        public_key_b64url: kp.publicKeyB64url,
      })}\n`,
    );
    return;
  }

  if (command === "sign-keybind") {
    if (!values.principal || !values["ed25519-key-file"] || !values["x25519-pubkey"]) {
      usage("--principal, --ed25519-key-file, and --x25519-pubkey are required");
    }
    const edPriv = readPrivateKeyFile(values["ed25519-key-file"], "ed25519", {
      enforceMode: !values["allow-loose-key-mode"],
    });
    const binding = signX25519KeyBinding({
      principalId: values.principal,
      x25519Pubkey: values["x25519-pubkey"],
      ed25519PrivateKey: edPriv,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, binding })}\n`);
    return;
  }

  if (command === "verify-keybind") {
    if (!values.principal || !values["ed25519-pubkey"] || !values["x25519-pubkey"] || !values.signature) {
      usage("--principal, --ed25519-pubkey, --x25519-pubkey, and --signature are required");
    }
    const valid = verifyX25519KeyBinding({
      principalId: values.principal,
      ed25519Pubkey: values["ed25519-pubkey"],
      x25519Pubkey: values["x25519-pubkey"],
      signatureEd25519: values.signature,
    });
    process.stdout.write(`${JSON.stringify({ ok: valid, valid })}\n`);
    process.exit(valid ? 0 : 1);
  }

  const { client, stateStore } = buildClient(values);
  try {
    if (command === "send" || command === "reply") {
      const body = values["body-json"]
        ? parseJsonArg(values["body-json"], "--body-json")
        : values.text !== undefined
          ? { text: values.text }
          : usage("Either --text or --body-json is required");
      const metadata = values["metadata-json"]
        ? parseJsonArg(values["metadata-json"], "--metadata-json")
        : null;
      const fn = command === "reply" ? client.reply : client.send;
      const res = await fn({
        toPrincipalId: values.to,
        threadId: values.thread,
        messageId: values["message-id"],
        inReplyTo: values["in-reply-to"],
        idempotencyKey: values["idempotency-key"],
        logicalKey: values["logical-key"],
        contentMode: values.mode,
        body,
        metadata,
      });
      process.stdout.write(`${JSON.stringify(res)}\n`);
      return;
    }

    if (command === "poll") {
      const res = await client.poll({
        afterSeq: values["after-seq"] !== undefined ? Number(values["after-seq"]) : stateStore?.getHighestAckedSeq() || 0,
        limit: values.limit ? Number(values.limit) : undefined,
        leaseMs: values["lease-ms"] ? Number(values["lease-ms"]) : undefined,
        waitMs: values["wait-ms"] ? Number(values["wait-ms"]) : 0,
        threadId: values.thread || null,
        fromPrincipalId: values.from || null,
      });
      if (stateStore) {
        if (typeof res.highest_acked_seq === "number") {
          stateStore.advanceHighestAckedSeq(res.highest_acked_seq);
        }
        for (const msg of res.messages || []) {
          stateStore.beginInboundProcessing({
            messageId: msg.message_id,
            seq: msg.seq,
            threadId: msg.thread_id,
            inReplyTo: msg.in_reply_to ?? null,
            fromPrincipalId: msg.from_principal_id,
            toPrincipalId: msg.to_principal_id,
            contentMode: msg.content_mode,
            leaseId: msg.lease_id,
            deliveryCount: msg.delivery_count || 1,
          });
        }
      }
      process.stdout.write(`${JSON.stringify(res)}\n`);
      return;
    }

    if (command === "ack") {
      const res = await client.ack({
        messageId: values["message-id"],
        leaseId: values["lease-id"],
      });
      if (stateStore && values["message-id"]) {
        const existing = stateStore.getInbound(values["message-id"]);
        stateStore.markInboundAcked({
          messageId: values["message-id"],
          seq: existing?.seq ?? null,
          leaseId: values["lease-id"],
          ackedAt: res.acked_at || new Date().toISOString(),
        });
      }
      process.stdout.write(`${JSON.stringify(res)}\n`);
      return;
    }

    if (command === "status") {
      const res = await client.status({
        messageId: values["message-id"] || null,
        threadId: values.thread || null,
        limit: values.limit ? Number(values.limit) : null,
      });
      process.stdout.write(`${JSON.stringify(res)}\n`);
      return;
    }

    if (command === "watch") {
      const explicitAfterSeq = values["after-seq"] !== undefined ? Number(values["after-seq"]) : null;
      const explicitLastEventId = values["last-event-id"] || null;
      const storedLastEventId = stateStore?.getLastEventId() || null;
      const watchLastEventId = explicitLastEventId || (explicitAfterSeq !== null ? null : storedLastEventId);
      const watchAfterSeq = watchLastEventId !== null ? null : (explicitAfterSeq ?? (stateStore?.getHighestAckedSeq() || null));
      const stream = client.openEventsStream({
        afterSeq: watchAfterSeq,
        lastEventId: watchLastEventId,
        fromPrincipalId: values.from || null,
        threadId: values.thread || null,
        onHeartbeat: (hb) => {
          process.stdout.write(`${JSON.stringify({ event: "heartbeat", ...hb })}\n`);
        },
        onMessage: (evt, meta) => {
          if (stateStore && meta.id) stateStore.setLastEventId(meta.id);
          process.stdout.write(`${JSON.stringify({ event: "mailbox.message", id: meta.id, data: evt })}\n`);
        },
        onRevoked: (payload, meta) => {
          process.stdout.write(`${JSON.stringify({ event: "revoked", data: payload, ...meta })}\n`);
        },
        onError: (err) => {
          process.stderr.write(`${JSON.stringify({ error: err.code || "error", message: err.message })}\n`);
        },
      });
      process.on("SIGINT", () => stream.close());
      process.on("SIGTERM", () => stream.close());
      await stream.ready;
      await stream.closed;
    }
  } finally {
    if (stateStore) stateStore.close();
  }
};

main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({
      error: err?.code || "error",
      status: err?.status ?? null,
      message: err?.message || String(err),
    })}\n`,
  );
  process.exit(1);
});

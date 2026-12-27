const crypto = require("crypto");
const express = require("express");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const {
  createInstanceProof,
  kInstanceFile,
  kProofPath,
} = require("../../lib/server/instance-proof");
const { createServerLifecycle } = require("../../lib/server/init/server-lifecycle");

const kLoopback = "127.0.0.1";

/** What a client of the record does: ask with a new nonce, and compare with its own signature. */
const checkProof = async ({ key, address, port }) => {
  const nonce = crypto.randomBytes(32).toString("hex");
  const response = await fetch(`http://${address}:${port}${kProofPath}?nonce=${nonce}`);
  const signature = crypto
    .createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify(["alphaclaw-instance-v1", nonce, address, port]))
    .digest("hex");
  return (await response.json()).proof === signature;
};

describe("server/instance-proof", () => {
  let dir;
  let closers;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-proof-"));
    closers = [];
  });

  afterEach(async () => {
    await Promise.all(closers.map((close) => close()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const listen = async (handler, host = kLoopback) => {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, host, resolve));
    const close = () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    closers.push(close);
    return { ...server.address(), server, close };
  };

  const startInstall = async (name = "data", host = kLoopback) => {
    const rootDir = path.join(dir, name);
    fs.mkdirSync(rootDir, { recursive: true });
    const proof = createInstanceProof({ fs, rootDir });
    const app = express();
    proof.registerRoute(app);
    const listener = await listen(app, host);
    proof.publish(listener.server.address());
    const file = path.join(rootDir, kInstanceFile);
    return { ...listener, proof, file, record: JSON.parse(fs.readFileSync(file, "utf8")) };
  };

  const ask = (port, query) => fetch(`http://${kLoopback}:${port}${kProofPath}${query}`);

  it("publishes where it listens and what it runs, and then proves it", async () => {
    const { record, port } = await startInstall();
    expect(record).toEqual({
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      pid: process.pid,
      address: kLoopback,
      port,
      version: require("../../package.json").version,
      appDir: path.resolve(__dirname, "..", ".."),
    });
    expect(await checkProof(record)).toBe(true);
    expect(fs.readdirSync(path.join(dir, "data"))).toEqual([kInstanceFile]);
  });

  it.skipIf(process.platform === "win32")("keeps the key private", async () => {
    const { file } = await startInstall();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("uses a new key at every start", async () => {
    const first = await startInstall();
    const second = await startInstall();
    expect(second.record.key).not.toBe(first.record.key);
    expect(await checkProof({ ...first.record, port: second.port })).toBe(false);
  });

  it("does not take a second install for the first", async () => {
    const first = await startInstall("first");
    const second = await startInstall("second");
    expect(await checkProof({ ...first.record, port: second.port })).toBe(false);
  });

  it("rejects a program that passes the question on to the real server", async () => {
    const real = await startInstall();
    const relay = await listen((req, res) => {
      http.get({ host: kLoopback, port: real.port, path: req.url }, (answer) => answer.pipe(res));
    });
    expect(await checkProof({ ...real.record, port: relay.port })).toBe(false);
  });

  it("proves itself through a server that listens on all addresses", async () => {
    const { record } = await startInstall("data", "0.0.0.0");
    expect(record.address).toBe(kLoopback);
    expect(await checkProof(record)).toBe(true);
  });

  it.each(["", "?nonce=", "?nonce=abc", `?nonce=${"A".repeat(64)}`, `?nonce[]=${"a".repeat(64)}`])(
    "refuses the nonce in %j",
    async (query) => {
      const { port } = await startInstall();
      const response = await ask(port, query);
      expect(response.status).toBe(400);
      expect(await response.json()).not.toHaveProperty("proof");
    },
  );

  it("never returns the key", async () => {
    const { port, record } = await startInstall();
    const response = await ask(port, `?nonce=${crypto.randomBytes(32).toString("hex")}`);
    const text = await response.text();
    expect(Object.keys(JSON.parse(text))).toEqual(["proof"]);
    expect(text).not.toContain(record.key);
  });

  it("starts without a record when the file cannot be written", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const proof = createInstanceProof({ fs, rootDir: path.join(dir, "missing") });
    expect(() => proof.publish({ address: kLoopback, port: 1 })).not.toThrow();
    expect(error).toHaveBeenCalledOnce();
  });

  it("does not throw when its temporary file cannot be removed either", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const rootDir = path.join(dir, "data");
    fs.mkdirSync(path.join(rootDir, `${kInstanceFile}.${process.pid}.tmp`), { recursive: true });
    const proof = createInstanceProof({ fs, rootDir });
    expect(() => proof.publish({ address: kLoopback, port: 1 })).not.toThrow();
    expect(error).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(rootDir, kInstanceFile))).toBe(false);
  });

  it("is published once the server listens, and before anything boots", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const order = [];
    const server = http.createServer();
    const lifecycle = createServerLifecycle({
      server,
      PORT: 0,
      isOnboarded: () => true,
      onBound: () => order.push(server.address() ? "published" : "too early"),
      runOnboardedBootSequence: () => order.push("boot"),
    });
    lifecycle.startListening();
    expect(order).toEqual([]);
    await new Promise((resolve) => server.once("listening", resolve));
    expect(order).toEqual(["published", "boot"]);
    await new Promise((resolve) => server.close(resolve));
  });
});

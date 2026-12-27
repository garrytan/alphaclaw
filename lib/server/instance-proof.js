/**
 * Lets a local client check which AlphaClaw install it is talking to.
 *
 * Port, path and version do not identify an install: two of them can share a version, and even a
 * port, on different loopback addresses. So each start writes a new random key to a private file
 * in the data folder. A client that can read this file sends a random nonce, and the server signs
 * it with the key, together with the address and port that the request arrived on. Those stop
 * another program from passing the question on to the real server.
 *
 * It does not protect from a program that runs as the same user: that can read the key and .env.
 */
const crypto = require("crypto");
const path = require("path");
const { version: kVersion } = require("../../package.json");

const kInstanceFile = "alphaclaw-instance.json";
const kProofPath = "/instance-proof";
const kProofContext = "alphaclaw-instance-v1";
const kNoncePattern = /^[0-9a-f]{64}$/;
const kAppDir = path.resolve(__dirname, "..", "..");

/** An IPv4 client of a dual-stack server shows up as ::ffff:a.b.c.d. */
const plainAddress = (address) => String(address || "").replace(/^::ffff:/i, "");

const signProof = ({ key, nonce, address, port }) =>
  crypto
    .createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify([kProofContext, nonce, plainAddress(address), port]))
    .digest("hex");

const createInstanceProof = ({ fs, rootDir }) => {
  const key = crypto.randomBytes(32).toString("hex");
  const file = path.join(rootDir, kInstanceFile);

  /** The route is public, as /health is: the client has no session yet. It only returns a signature. */
  const registerRoute = (app) => {
    app.get(kProofPath, (req, res) => {
      const { nonce } = req.query;
      if (typeof nonce !== "string" || !kNoncePattern.test(nonce)) {
        return res.status(400).json({ error: "nonce must be 64 lowercase hex characters" });
      }
      const { localAddress, localPort } = req.socket;
      res.set("Cache-Control", "no-store");
      return res.json({ proof: signProof({ key, nonce, address: localAddress, port: localPort }) });
    });
  };

  /** Write the key and where this server listens. Call it once the server is listening. */
  const publish = ({ address, port }) => {
    // A server on all addresses is reached through loopback.
    const reachable = { "0.0.0.0": "127.0.0.1", "::": "::1" }[address] || address;
    const record = {
      key,
      pid: process.pid,
      address: reachable,
      port,
      version: kVersion,
      appDir: kAppDir,
    };
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      fs.rmSync(temporary, { force: true });
      fs.writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } catch (err) {
      console.error(`[alphaclaw] Could not write ${kInstanceFile}: ${err.message}`);
      try {
        fs.rmSync(temporary, { force: true });
      } catch {}
    }
  };

  return { registerRoute, publish };
};

module.exports = { createInstanceProof, kInstanceFile, kProofPath };

import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import compat from "./openclaw-doctor-compat.js";

const canonicalize = (filePath) => {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
};

// Transform only the exact pinned core module, in memory, for this Doctor child.
// Neither installed package files nor the Gateway process are modified.
const root = process.env[compat.kDoctorCompatRootEnvKey];
const version = process.env[compat.kDoctorCompatVersionEnvKey];
const entry = root ? compat.getDoctorCompatEntry(version) : null;
if (root && entry) {
  const target = canonicalize(path.join(root, entry.relativeModulePath));
  const targetBasename = path.basename(target);
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.startsWith("file:") || !url.includes(targetBasename)) {
        return result;
      }
      const filePath = fileURLToPath(url);
      if (filePath !== target && canonicalize(filePath) !== target) {
        return result;
      }
      return {
        ...result,
        source: compat.patchDoctorConfigRepair(result.source, { version: entry.version }),
      };
    },
  });
}

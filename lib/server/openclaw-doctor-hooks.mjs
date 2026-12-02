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

// Transform only the exact pinned core module, in memory, for this Doctor child,
// and re-verify the pinned helper chunk when loaded. Neither installed package
// files nor the Gateway process are modified.
const root = process.env[compat.kDoctorCompatRootEnvKey];
const version = process.env[compat.kDoctorCompatVersionEnvKey];
const entry = root ? compat.getDoctorCompatEntry(version) : null;
if (root && entry) {
  const target = canonicalize(path.join(root, entry.relativeModulePath));
  const targetBasename = path.basename(target);
  const helper = canonicalize(path.join(root, entry.relativeHelperPath));
  const helperBasename = path.basename(helper);
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.startsWith("file:")) {
        return result;
      }
      const isTarget = url.includes(targetBasename);
      const isHelper = !isTarget && url.includes(helperBasename);
      if (!isTarget && !isHelper) {
        return result;
      }
      const filePath = fileURLToPath(url);
      if (isTarget) {
        if (filePath !== target && canonicalize(filePath) !== target) {
          return result;
        }
        return {
          ...result,
          source: compat.patchDoctorConfigRepair(result.source, { version: entry.version }),
        };
      }
      if (filePath !== helper && canonicalize(filePath) !== helper) {
        return result;
      }
      compat.verifyDoctorCompatHelper(result.source, { version: entry.version });
      return result;
    },
  });
}

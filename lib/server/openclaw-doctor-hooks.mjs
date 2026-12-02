import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import compat from "./openclaw-doctor-compat.js";

const strictCanonicalize = (filePath) => {
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
};

const fileUrlToPath = (url) => {
  if (typeof url !== "string" || !url.startsWith("file:")) return null;
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
};

const canonicalParentJoin = (filePath) => {
  const parent = strictCanonicalize(path.dirname(filePath));
  return parent ? path.join(parent, path.basename(filePath)) : null;
};

// Transform only the exact pinned core module, in memory, for this Doctor child,
// bind its injected helper import to the exact pinned helper path, and re-verify
// the pinned helper chunk when loaded. Neither installed package files nor the
// Gateway process are modified.
const root = process.env[compat.kDoctorCompatRootEnvKey];
const version = process.env[compat.kDoctorCompatVersionEnvKey];
const entry = root ? compat.getDoctorCompatEntry(version) : null;
if (root && entry) {
  const canonicalRoot = strictCanonicalize(root);
  if (canonicalRoot) {
    const target = path.join(canonicalRoot, entry.relativeModulePath);
    const targetBasename = path.basename(target);
    const helper = path.join(canonicalRoot, entry.relativeHelperPath);
    const helperBasename = path.basename(helper);
    const patchedTargetUrls = new Set();
    const expectedHelperUrls = new Set();

    const isTargetUrl = (url) => {
      if (patchedTargetUrls.has(url)) return true;
      const filePath = fileUrlToPath(url);
      if (!filePath || path.basename(filePath) !== targetBasename) return false;
      return strictCanonicalize(filePath) === target || canonicalParentJoin(filePath) === target;
    };

    registerHooks({
      resolve(specifier, context, nextResolve) {
        const resolved = nextResolve(specifier, context);
        if (specifier !== entry.helperSpecifier || !isTargetUrl(context?.parentURL)) {
          return resolved;
        }
        const resolvedPath = fileUrlToPath(resolved?.url);
        if (!resolvedPath) {
          throw new Error(
            `Unexpected OpenClaw ${entry.version} Doctor helper module URL; refusing compatibility shim`,
          );
        }
        const resolvedCanonical = strictCanonicalize(resolvedPath);
        if (resolvedCanonical !== helper) {
          throw new Error(
            `Unexpected OpenClaw ${entry.version} Doctor helper module path; refusing compatibility shim`,
          );
        }
        expectedHelperUrls.add(resolved.url);
        return resolved;
      },
      load(url, context, nextLoad) {
        const result = nextLoad(url, context);
        if (expectedHelperUrls.has(url)) {
          const helperFilePath = fileUrlToPath(url);
          if (!helperFilePath || strictCanonicalize(helperFilePath) !== helper) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor helper module path; refusing compatibility shim`,
            );
          }
          compat.verifyDoctorCompatHelper(result?.source, { version: entry.version });
          return result;
        }
        const filePath = fileUrlToPath(url);
        if (!filePath) {
          return result;
        }
        const base = path.basename(filePath);
        const maybeTarget = base === targetBasename;
        const maybeHelper = !maybeTarget && base === helperBasename;
        if (!maybeTarget && !maybeHelper) {
          return result;
        }
        const canonical = strictCanonicalize(filePath);
        const logical = canonicalParentJoin(filePath);
        if (maybeTarget) {
          if (logical === target && canonical !== target) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor module symlink; refusing compatibility shim`,
            );
          }
          if (canonical !== target) {
            return result;
          }
          patchedTargetUrls.add(url);
          return {
            ...result,
            source: compat.patchDoctorConfigRepair(result?.source, { version: entry.version }),
          };
        }
        if (logical === helper && canonical !== helper) {
          throw new Error(
            `Unexpected OpenClaw ${entry.version} Doctor helper module symlink; refusing compatibility shim`,
          );
        }
        if (canonical !== helper) {
          return result;
        }
        compat.verifyDoctorCompatHelper(result?.source, { version: entry.version });
        return result;
      },
    });
  }
}

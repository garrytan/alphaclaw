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
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
};

const resolveRequestedPath = (specifier, parentURL) => {
  if (typeof specifier !== "string" || !specifier) return null;
  if (specifier.startsWith("file:")) {
    return fileUrlToPath(specifier);
  }
  if (path.isAbsolute(specifier)) {
    return path.resolve(specifier.split(/[?#]/, 1)[0]);
  }
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    typeof parentURL === "string" &&
    parentURL.startsWith("file:")
  ) {
    try {
      const parsed = new URL(specifier, parentURL);
      parsed.search = "";
      parsed.hash = "";
      return fileURLToPath(parsed);
    } catch {
      return null;
    }
  }
  return null;
};

const canonicalParentJoin = (filePath) => {
  const parent = strictCanonicalize(path.dirname(filePath));
  return parent ? path.join(parent, path.basename(filePath)) : null;
};

// Transform only the exact pinned core module, in memory, for this Doctor child,
// bind both the armed repair module and its injected helper import to their exact
// pinned paths before symlink resolution, and re-verify both chunks when loaded.
// Neither installed package files nor the Gateway process are modified.
export const installDoctorCompatHooks = ({
  root,
  entry,
  registerHooksImpl = registerHooks,
} = {}) => {
  if (!root || !entry) return false;
  const canonicalRoot = strictCanonicalize(root);
  if (!canonicalRoot) return false;
    const target = path.join(canonicalRoot, entry.relativeModulePath);
    const targetSegments = entry.relativeModulePath.split("/");
    const targetBasename = path.basename(target);
    const helper = path.join(canonicalRoot, entry.relativeHelperPath);
    const helperSegments = entry.relativeHelperPath.split("/");
    const helperBasename = path.basename(helper);
    const expectedTargetUrls = new Set();
    const patchedTargetUrls = new Set();
    const expectedHelperUrls = new Set();

    const isRequestedPathFor = (requestedPath, expectedPath, relSegments) => {
      if (!requestedPath || path.basename(requestedPath) !== relSegments[relSegments.length - 1]) {
        return false;
      }
      if (strictCanonicalize(requestedPath) === expectedPath) return true;
      if (canonicalParentJoin(requestedPath) === expectedPath) return true;
      let cursor = requestedPath;
      for (let i = relSegments.length - 1; i >= 0; i -= 1) {
        if (path.basename(cursor) !== relSegments[i]) return false;
        cursor = path.dirname(cursor);
      }
      return strictCanonicalize(cursor) === canonicalRoot;
    };

    const isTargetUrl = (url) => {
      if (patchedTargetUrls.has(url) || expectedTargetUrls.has(url)) return true;
      const filePath = fileUrlToPath(url);
      if (!filePath || path.basename(filePath) !== targetBasename) return false;
      return strictCanonicalize(filePath) === target || canonicalParentJoin(filePath) === target;
    };

    registerHooksImpl({
      resolve(specifier, context, nextResolve) {
        const requestedPath = resolveRequestedPath(specifier, context?.parentURL);
        const wantsTarget = isRequestedPathFor(requestedPath, target, targetSegments);
        const wantsHelper =
          (specifier === entry.helperSpecifier && isTargetUrl(context?.parentURL)) ||
          isRequestedPathFor(requestedPath, helper, helperSegments);
        const resolved = nextResolve(specifier, context);
        if (wantsTarget) {
          const resolvedPath = fileUrlToPath(resolved?.url);
          if (!resolvedPath) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor module URL; refusing compatibility shim`,
            );
          }
          if (strictCanonicalize(resolvedPath) !== target) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor module path; refusing compatibility shim`,
            );
          }
          expectedTargetUrls.add(resolved.url);
          return resolved;
        }
        if (wantsHelper) {
          const resolvedPath = fileUrlToPath(resolved?.url);
          if (!resolvedPath) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor helper module URL; refusing compatibility shim`,
            );
          }
          if (strictCanonicalize(resolvedPath) !== helper) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor helper module path; refusing compatibility shim`,
            );
          }
          expectedHelperUrls.add(resolved.url);
          return resolved;
        }
        return resolved;
      },
      load(url, context, nextLoad) {
        const result = nextLoad(url, context);
        if (expectedTargetUrls.has(url)) {
          const targetFilePath = fileUrlToPath(url);
          if (!targetFilePath || strictCanonicalize(targetFilePath) !== target) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor module path; refusing compatibility shim`,
            );
          }
          patchedTargetUrls.add(url);
          return {
            ...result,
            source: compat.patchDoctorConfigRepair(result?.source, { version: entry.version, entry }),
          };
        }
        if (expectedHelperUrls.has(url)) {
          const helperFilePath = fileUrlToPath(url);
          if (!helperFilePath || strictCanonicalize(helperFilePath) !== helper) {
            throw new Error(
              `Unexpected OpenClaw ${entry.version} Doctor helper module path; refusing compatibility shim`,
            );
          }
          compat.verifyDoctorCompatHelper(result?.source, { version: entry.version, entry });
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
            source: compat.patchDoctorConfigRepair(result?.source, { version: entry.version, entry }),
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
        compat.verifyDoctorCompatHelper(result?.source, { version: entry.version, entry });
        return result;
      },
    });
    return true;
};

// Production --import entry point: only resolves against the frozen built-in
// compat table (never accepts an entry or patch payload from env vars).
const envRoot = process.env[compat.kDoctorCompatRootEnvKey];
const envVersion = process.env[compat.kDoctorCompatVersionEnvKey];
const envEntry = envRoot ? compat.getDoctorCompatEntry(envVersion) : null;
if (envRoot && envEntry) {
  installDoctorCompatHooks({ root: envRoot, entry: envEntry });
}

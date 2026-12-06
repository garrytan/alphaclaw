const { createHash } = require("node:crypto");
const path = require("node:path");

const kSyntheticVersion = "2026.11.12";
const kRelativeModulePath = "dist/automatic-config-repair-O6pE635A.mjs";
const kRelativeHelperPath = "dist/plugin-setup-module-ClPG_aI5.mjs";
const kHelperSpecifier = "./plugin-setup-module-ClPG_aI5.mjs";

const kOriginalStatement =
  "const d=t?restoreDoctorConfigEnvRefs(u,prepareDoctorConfigReferenceSource(e)):u;";
const kPatchedStatement =
  "const d=t?await withPluginContracts(()=>{const __seen=new Set;return __alphaclawPreparedRead(()=>{try{return restoreDoctorConfigEnvRefs(u,prepareDoctorConfigReferenceSource(e))}catch(__err){if(__err instanceof __alphaclawPrepErr){const __k=`${__err.record?.id}\0${__err.source}\0${__err.rootDir}\0${__err.stateOperations}`;if(__seen.has(__k))throw new Error(`${__err.message} (repeated preparation request)`,{cause:__err});__seen.add(__k)}throw __err}})}):u;";

const kSyntheticRepairSource = [
  "async function withPluginContracts(fn) { return await fn(); }",
  "function prepareDoctorConfigReferenceSource(snapshot) { return snapshot; }",
  "function restoreDoctorConfigEnvRefs(config, refSource) { return { ...config, restored: Boolean(refSource) }; }",
  "async function planAutomaticConfigRepair(e, u = {}, t = false) {",
  `  ${kOriginalStatement}`,
  "  return { writeConfig: d };",
  "}",
  "export { planAutomaticConfigRepair as r };",
  "",
].join("\n");

const kSyntheticHelperSource = [
  "export class t extends Error {",
  "  constructor(record, source, rootDir, stateOperations) {",
  "    super(`Plugin ${record?.id} Doctor source must be prepared before loading`);",
  "    this.record = record;",
  "    this.source = source;",
  "    this.rootDir = rootDir;",
  "    this.stateOperations = stateOperations;",
  "  }",
  "}",
  "export async function a(run) {",
  "  return await run();",
  "}",
  "",
].join("\n");

const sha256Hex = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

const kSyntheticCompatEntry = Object.freeze({
  version: kSyntheticVersion,
  issue: "openclaw/openclaw#203442",
  relativeModulePath: kRelativeModulePath,
  relativeHelperPath: kRelativeHelperPath,
  helperSpecifier: kHelperSpecifier,
  sourceBytes: Buffer.byteLength(kSyntheticRepairSource, "utf8"),
  sourceSha256: sha256Hex(kSyntheticRepairSource),
  helperBytes: Buffer.byteLength(kSyntheticHelperSource, "utf8"),
  helperSha256: sha256Hex(kSyntheticHelperSource),
  importPrefix: `import{a as __alphaclawPreparedRead,t as __alphaclawPrepErr}from"${kHelperSpecifier}";`,
  originalStatement: kOriginalStatement,
  patchedStatement: kPatchedStatement,
});

const kSyntheticCompatEntries = Object.freeze({
  [kSyntheticVersion]: kSyntheticCompatEntry,
});

const kTestHooksPath = path.join(__dirname, "doctor-compat-test-hooks.mjs");

module.exports = {
  kSyntheticVersion,
  kSyntheticRepairSource,
  kSyntheticHelperSource,
  kSyntheticCompatEntry,
  kSyntheticCompatEntries,
  kTestHooksPath,
};

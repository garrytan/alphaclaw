import compat from "../../../lib/server/openclaw-doctor-compat.js";
import { installDoctorCompatHooks } from "../../../lib/server/openclaw-doctor-hooks.mjs";
import fixture from "./doctor-compat-fixture.js";

// Test-only --import entry point: resolves strictly against the static
// synthetic fixture entry (never from untrusted environment payloads) and
// exercises the exact production installDoctorCompatHooks implementation.
const root = process.env[compat.kDoctorCompatRootEnvKey];
const version = process.env[compat.kDoctorCompatVersionEnvKey];
const entry = root
  ? compat.getDoctorCompatEntry(version, { entries: fixture.kSyntheticCompatEntries })
  : null;
if (root && entry) {
  installDoctorCompatHooks({ root, entry });
}

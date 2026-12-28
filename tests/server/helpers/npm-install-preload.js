const fs = require("fs");
const path = require("path");

// A `--require` file that makes the real bin, started from this checkout,
// see itself as an npm install of the published package in `dir`.
const writeNpmInstallPreload = (dir) => {
  const modulePath = path.resolve(__dirname, "../../../lib/server/self-dependency");
  const selfDependency = { installDir: dir, key: "@chrysb/alphaclaw", spec: "0.9.18", isGit: false };
  const preloadPath = path.join(dir, "npm-install-preload.js");
  fs.writeFileSync(
    preloadPath,
    `require(${JSON.stringify(modulePath)}).resolveSelfDependency = () => (${JSON.stringify(selfDependency)});\n`,
  );
  return preloadPath;
};

module.exports = { writeNpmInstallPreload };

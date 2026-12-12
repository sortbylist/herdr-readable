// Exit successfully if the installed mod can serve Claude history with the locked dependencies.
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");

async function reusable(mod) {
  for (const file of ["package.json", "package-lock.json"]) {
    if (!fs.readFileSync(path.join(__dirname, file)).equals(fs.readFileSync(path.join(mod, file)))) return false;
  }
  const modules = path.join(mod, "node_modules");
  const locked = require("./package-lock.json").packages;
  const installed = require(path.join(modules, ".package-lock.json")).packages;
  for (const [name, pkg] of Object.entries(locked)) {
    if (!name || (pkg.optional && !installed[name])) continue;
    if (installed[name]?.integrity !== pkg.integrity || !fs.existsSync(path.join(mod, name, "package.json"))) return false;
  }
  const name = "@anthropic-ai/claude-agent-sdk";
  if (require(path.join(modules, name, "package.json")).version !== locked[`node_modules/${name}`].version) return false;
  const resolve = createRequire(path.join(mod, "local-history.cjs")).resolve;
  const sdk = await import(pathToFileURL(resolve(name)));
  return [sdk.listSessions, sdk.archiveSession, sdk.unarchiveSession].every(fn => typeof fn === "function");
}

reusable(path.resolve(process.argv[2])).then(ok => { process.exitCode = ok ? 0 : 1; }, () => { process.exitCode = 1; });

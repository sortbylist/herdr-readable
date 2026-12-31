const fs = require("node:fs");
const { join } = require("node:path");

const folder = process.argv[2];
const entries = [];
try {
  const directory = fs.opendirSync(folder);
  try {
    while (entries.length < 501) {
      const entry = directory.readSync();
      if (!entry) break;
      if (entry.name.toLowerCase() === ".git") continue;
      const link = entry.isSymbolicLink();
      const dir = link
        ? fs.statSync(join(folder, entry.name), { throwIfNoEntry: false })?.isDirectory() === true
        : entry.isDirectory();
      entries.push({ name: entry.name, link, dir });
    }
  } finally {
    directory.closeSync();
  }
  process.stdout.write(JSON.stringify(entries));
} catch (error) {
  process.stderr.write(error.message);
  process.exitCode = 1;
}

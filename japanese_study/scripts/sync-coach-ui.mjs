// The Hub owns the shared view. Vendor its two public assets for a standalone, offline MCP build.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const [, , hub, mode] = process.argv;
if (!hub || !["--check", "--sync"].includes(mode)) throw new Error("Usage: node scripts/sync-coach-ui.mjs <hub-root> --check|--sync");
for (const name of ["coach.css", "coach.js"]) {
  const text = (await readFile(resolve(hub, "src/japanese_study_hub/web_assets", name), "utf8")).replaceAll("\r\n", "\n");
  const local = new URL("../src/ui/" + name, import.meta.url);
  if (mode === "--sync") await writeFile(local, text);
  else if ((await readFile(local, "utf8")).replaceAll("\r\n", "\n") !== text) throw new Error("Out of sync: " + name);
}

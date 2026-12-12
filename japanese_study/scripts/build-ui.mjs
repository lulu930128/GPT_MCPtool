import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = resolve(root, process.argv[2] || "dist", "src/ui");
await mkdir(target, { recursive: true });
for (const name of ["review.html", "review.css", "bridge.js", "review.js"]) {
  const files = name === "review.js" ? ["coach.js", name] : name === "review.css" ? [name, "coach.css"] : [name];
  const parts = await Promise.all(files.map(file => readFile(resolve(root, "src/ui", file), "utf8")));
  await writeFile(resolve(target, name), parts.join("\n"));
}

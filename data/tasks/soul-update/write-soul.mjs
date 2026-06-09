import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const content = process.env.SOUL_CONTENT || "";
if (!content.trim()) {
  throw new Error("SOUL_CONTENT is required");
}
const path = join(homedir(), ".clara", "identity", "SOUL.md");
await writeFile(path, content, "utf8");
console.log(JSON.stringify({ ok: true, path: "~/.clara/identity/SOUL.md", bytes: Buffer.byteLength(content, "utf8") }));

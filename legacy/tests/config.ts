import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const path = fileURLToPath(new URL("../.test-config.json", import.meta.url))
const config = (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, string | undefined>
export default config

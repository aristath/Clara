import { readFileSync } from "node:fs"
import { join } from "node:path"
import { appRoot } from "./app-root.ts"
import type defaults from "../../../../data/runtime.json"

const runtime = JSON.parse(readFileSync(join(appRoot(), "data/runtime.json"), "utf8")) as typeof defaults
export default runtime

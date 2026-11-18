import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { writeFirebaseConfig } from "./firebase-config.ts"

writeFirebaseConfig(resolve(dirname(fileURLToPath(import.meta.url)), ".."), process.argv.includes("--android"))

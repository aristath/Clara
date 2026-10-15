import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { CLARA_DIR } from "../paths"
export const testAppRoot = () => join(CLARA_DIR, ".test-apps", randomUUID())

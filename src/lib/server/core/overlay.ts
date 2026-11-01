import { join } from "node:path"
import { homedir } from "node:os"

export const OVERLAY_DIR = join(homedir(), ".clara")

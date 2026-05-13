import { homedir } from "node:os"
import { join } from "node:path"

export const CLARA_DIR = join(homedir(), ".clara")
export const SHARED_DIR = join(CLARA_DIR, "shared")
export const USERS_DIR = join(CLARA_DIR, "users")

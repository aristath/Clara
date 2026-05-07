import { homedir } from "node:os"
import { join } from "node:path"

export const ASSISTANT_DIR = join(homedir(), ".assistant")
export const SHARED_DIR = join(ASSISTANT_DIR, "shared")
export const USERS_DIR = join(ASSISTANT_DIR, "users")

import { homedir } from "node:os"
import { join } from "node:path"

export const CLARA_DIR = join(homedir(), ".clara")
export const SHARED_DIR = join(CLARA_DIR, "shared")
export const USERS_DIR = join(CLARA_DIR, "users")
export const IDENTITY_DIR = join(CLARA_DIR, "identity")
export const TASK_DATA_DIR = join(CLARA_DIR, "task-data")

export const CLARA_SCOPE_ID = "clara"
export const GLOBAL_TASK_USER_ID = CLARA_SCOPE_ID
export const SHARED_MEMORY_USER_ID = CLARA_SCOPE_ID

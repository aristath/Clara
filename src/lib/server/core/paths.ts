import { homedir } from "node:os"
import { join } from "node:path"

export const CLARA_DIR = join(homedir(), ".clara")
export const SHARED_DIR = join(CLARA_DIR, "shared")
export const USERS_DIR = join(CLARA_DIR, "users")
export const PLAYBOOKS_DIR = join(CLARA_DIR, "playbooks")

export const CLARA_SCOPE_ID = "clara"
export const GLOBAL_PLAYBOOK_USER_ID = CLARA_SCOPE_ID
export const SHARED_MEMORY_USER_ID = CLARA_SCOPE_ID

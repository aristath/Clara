import { scratchpadPath } from "./engine.ts"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { currentUserId, sanitizeUserId } from "../core/users"

export function scratchpadRoot(userId?: string): string {
	return join(CLARA_DIR, "scratchpad", sanitizeUserId(userId ?? currentUserId()))
}

export function resolveScratchpadPath(path: string, root = scratchpadRoot()): string {
	return scratchpadPath(path, root)
}

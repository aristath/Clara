import { join } from "node:path"
import { userDataDir, currentUserId } from "../../core/users"
import { ToolJobStore } from "./store"

export function getToolJobStore(userId = currentUserId()): ToolJobStore {
	const directory = userDataDir(userId)
	return new ToolJobStore(join(directory, "tool-jobs"), [
		join(directory, ".state.sqlite"),
		join(directory, ".sessions.sqlite"),
	])
}

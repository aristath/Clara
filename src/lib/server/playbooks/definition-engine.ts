import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { PLAYBOOKS_DIR } from "../core/paths"
import { playbookQuery } from "./runtime-files/engine"
export interface DefinitionStoreOptions {
	corePlaybookDir?: string
	userPlaybookDir?: string
}
interface Failure {
	message: string
	cause?: Failure
}
function failure(value: Failure): Error {
	return new Error(value.message, value.cause ? { cause: failure(value.cause) } : undefined)
}
export function definitionQuery<T>(op: string, args: unknown[] = [], options: DefinitionStoreOptions = {}): T {
	const reply = playbookQuery<{ value: T; error?: Failure }>({
		domain: "definitions",
		op,
		args,
		corePlaybookDir: options.corePlaybookDir ?? join(appRoot(), "data", "playbooks"),
		userPlaybookDir: options.userPlaybookDir ?? PLAYBOOKS_DIR,
	})
	if (reply.error) throw failure(reply.error)
	return reply.value
}

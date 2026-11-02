import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { PLAYBOOKS_DIR } from "../core/paths"
import { playbookQuery } from "./runtime-files/engine"
export interface DefinitionStoreOptions {
	corePlaybookDir?: string
	userPlaybookDir?: string
}
export interface Failure {
	message: string
	cause?: Failure
}
export function playbookFailure(value: Failure): Error {
	return new Error(value.message, value.cause ? { cause: playbookFailure(value.cause) } : undefined)
}
export function definitionQuery<T>(op: string, args: unknown[] = [], options: DefinitionStoreOptions = {}): T {
	const reply = playbookQuery<{ value: T; error?: Failure }>({
		domain: "definitions",
		op,
		args,
		corePlaybookDir: options.corePlaybookDir ?? join(appRoot(), "data", "playbooks"),
		userPlaybookDir: options.userPlaybookDir ?? PLAYBOOKS_DIR,
	})
	if (reply.error) throw playbookFailure(reply.error)
	return reply.value
}

import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { PLAYBOOKS_DIR } from "../core/paths"
import { domainObservations, domainQuery, domainTransport, type DomainReply } from "../core/domain-client"
import { getSystemErrorName, getSystemErrorMessage } from "node:util"
export interface DefinitionStoreOptions {
	corePlaybookDir?: string
	userPlaybookDir?: string
}
export interface Failure {
	message: string
	cause?: Failure
	errno?: number
	path?: string
	syscall?: string
	outcomeUnknown?: boolean
}
export function playbookFailure(value: Failure): Error {
	const code = value.errno === undefined ? undefined : getSystemErrorName(value.errno)
	const message =
		code && value.path !== undefined && value.syscall
			? `${code}: ${getSystemErrorMessage(value.errno!)}, ${value.syscall} '${value.path}'`
			: value.message
	return Object.assign(new Error(message, value.cause ? { cause: playbookFailure(value.cause) } : undefined), {
		...(code ? { code, errno: value.errno, path: value.path, syscall: value.syscall } : {}),
		...(value.outcomeUnknown ? { outcomeUnknown: true } : {}),
	})
}
export function definitionQuery<T>(op: string, args: unknown[] = [], options: DefinitionStoreOptions = {}): T {
	let reply = domainTransport<{
		value: T
		next?: Record<string, unknown>
		error?: Failure
		definitionSources?: DomainReply<unknown>["definitionSources"]
	}>({
		domain: "playbook-definitions",
		definitionSources: domainObservations().definitionSources,
		request: {
			op,
			args,
			corePlaybookDir: options.corePlaybookDir ?? join(appRoot(), "data", "playbooks"),
			userPlaybookDir: options.userPlaybookDir ?? PLAYBOOKS_DIR,
		},
	})
	domainObservations({ definitionSources: reply.definitionSources })
	if (reply.next) reply = domainQuery<{ value: T; error?: Failure }>(reply.next).result
	if (reply.error) throw playbookFailure(reply.error)
	return reply.value
}

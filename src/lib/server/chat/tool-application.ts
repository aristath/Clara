import { domainQuery, domainQueryAsync, executionHostIdentity } from "../core/domain-client.ts"
import { decodeGoReply } from "../core/go-engine.ts"
import type { ToolContext, ToolResult } from "../tools/types.ts"
import { chatStore } from "./file-store.ts"

/** The native application uses the same conversation owner, guards and grants. */
function request(op: string, args: Record<string, unknown>, context: ToolContext = {}, files = chatStore()) {
	return {
		domain: "conversation-tool",
		op,
		args,
		directory: files.directory,
		user: files.userId,
		notify: files.notificationsEnabled,
		executionHost: executionHostIdentity,
		executionTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		context: {
			sessionId: context.sessionId,
			maxResultBytes: context.maxResultBytes,
			invocationId: context.invocationId,
		},
	}
}

export function conversationTool(
	op: string,
	args: Record<string, unknown>,
	context: ToolContext = {},
	files = chatStore(),
): ToolResult {
	const reply = domainQuery<ToolResult>(request(op, args, context, files))
	if (reply.error !== undefined) decodeGoReply(reply)
	return reply.result
}

export async function conversationToolWrite(
	op: string,
	args: Record<string, unknown>,
	context: ToolContext = {},
	files = chatStore(),
): Promise<ToolResult> {
	context.signal?.throwIfAborted()
	// Awaiting transport keeps the existing execution host able to retain native
	// prepared/saved outcomes through its existing domainObservations callback.
	const reply = await domainQueryAsync<ToolResult>({ ...request(op, args, context, files), public: true })
	if (reply.error !== undefined) decodeGoReply(reply)
	return reply.result
}

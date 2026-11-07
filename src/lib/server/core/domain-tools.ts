import { randomUUID } from "node:crypto"
import type { ToolContext, ToolResult } from "../tools/types.ts"
import { resolvePresenceDates } from "../presence/engine.ts"
import { domainQueryAsync } from "./domain-client.ts"
import { decodeGoReply } from "./go-engine.ts"

// The execution host retains invocation identity and the two JavaScript value
// codecs. Tool validation, storage decisions and result rendering belong to Go.
export async function executeDomainTool<T = ToolResult>(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext,
	fields: { scope?: unknown; agenda?: unknown; media?: unknown; context?: Record<string, unknown> } = {},
): Promise<T> {
	const request: Record<string, unknown> = {
		...fields,
		domain: "tool",
		op: name,
		args,
		callId: randomUUID(),
		invocationId: ctx?.invocationId,
		context: { ...fields.context, ...ctx, signal: undefined, agentRunner: !!ctx?.agentRunner },
		now: Date.now(),
		executionCwd: process.cwd(),
	}
	for (;;) {
		const reply = await domainQueryAsync<T>(request)
		if (reply.json) {
			request.json = JSON.stringify(args.value) ?? "undefined"
			continue
		}
		if (reply.codec && resolvePresenceDates(reply, reply.codec)) {
			request.pending = reply.codec
			continue
		}
		if (reply.syntax !== undefined) JSON.parse(reply.syntax)
		if (reply.error !== undefined)
			decodeGoReply({ error: reply.error, code: reply.code, errno: reply.errno, published: reply.published })
		for (const warning of reply.warnings ?? []) console.warn(warning)
		return reply.result
	}
}

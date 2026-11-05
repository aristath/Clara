import { randomUUID } from "node:crypto"
import type { ToolContext, ToolResult } from "../tools/types.ts"
import { resolvePresenceDates } from "../presence/engine.ts"
import { domainQueryAsync } from "./domain-client.ts"
import { decodeGoReply } from "./go-engine.ts"

// The execution host retains invocation identity and the two JavaScript value
// codecs. Tool validation, storage decisions and result rendering belong to Go.
export async function executeDomainTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext,
): Promise<ToolResult> {
	const request: Record<string, unknown> = {
		domain: "tool",
		op: name,
		args,
		callId: randomUUID(),
		invocationId: ctx?.invocationId,
		now: Date.now(),
	}
	for (;;) {
		const reply = await domainQueryAsync<ToolResult>(request)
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
			decodeGoReply({ error: reply.error, errno: reply.errno, published: reply.published })
		return reply.result
	}
}

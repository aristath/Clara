import { randomUUID } from "node:crypto"
import { afterEach } from "vitest"
import { currentUserId, runWithUserContext } from "../core/users"
import { acknowledgeTool, callBuiltinTool, type ToolContext, type ToolPublication } from "./registry"
import { stopToolJobs } from "./jobs/service"
import { builtinToolDefinition } from "./native-registry"

// Each test is a real caller with its own invocation and publication lifetime.
const publications: ToolPublication[] = []
export async function settleTestTools() {
	const settled = await Promise.allSettled(
		publications
			.splice(0)
			.map((publication) => runWithUserContext(publication.owner.userId, () => acknowledgeTool(publication))),
	)
	await stopToolJobs()
	for (const result of settled) if (result.status === "rejected") throw result.reason
}
afterEach(settleTestTools)

export function testToolContext(context: ToolContext = {}): ToolContext {
	return {
		...context,
		invocation: context.invocation ?? {
			callId: randomUUID(),
			owner: {
				userId: currentUserId(),
				runId: randomUUID(),
				workspace: process.cwd(),
				profile: context.profile,
			},
		},
		publications,
	}
}

export function callTestTool(name: string, args: Record<string, unknown>, context: ToolContext = {}) {
	return callBuiltinTool(name, args, testToolContext(context))
}

export function testTool(name: string) {
	return {
		name,
		get definition() {
			return builtinToolDefinition(name)
		},
		execute: async (args: Record<string, unknown>, context?: ToolContext) =>
			(await callTestTool(name, args, context))!,
	}
}

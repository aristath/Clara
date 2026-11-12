import runtime from "../core/runtime-config"
import { CLARA_DIR } from "../core/paths"
import { configureTestCoreMedia } from "../../../server/test-core-owner"
import { randomUUID } from "node:crypto"
import { afterEach } from "vitest"
import { currentUserId, runWithUserContext } from "../core/users"
import { acknowledgeTool, callBuiltinTool, type ToolContext, type ToolPublication } from "./registry"
import { stopToolJobs } from "./jobs/service"
import { builtinToolDefinition } from "./native-registry"
import { emitRunParts, type ChatRun } from "../chat/run-state"
import { toolResultToText } from "./types"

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
	if (name === "media_extract_frames" || name === "media_stitch_videos")
		configureTestCoreMedia(CLARA_DIR, runtime.media)
	return callBuiltinTool(name, args, testToolContext(context))
}

/** Seed the real originating call, then use the native tool owner directly. */
export async function callTestChatTool(
	run: ChatRun,
	name: string,
	args: Record<string, unknown>,
	callId = name,
	profile: ToolContext["profile"] = "chat",
) {
	await emitRunParts(run, [{ type: "tool_call", id: callId, name, args: JSON.stringify(args) }])
	const result = await callTestTool(name, args, {
		profile,
		sessionId: run.sessionId ?? undefined,
		signal: run.abort.signal,
		invocation: {
			callId,
			owner: {
				userId: run.userId,
				runId: run.id,
				sessionId: run.sessionId ?? undefined,
				messageId: run.assistantMessageId || undefined,
				workspace: "/tmp",
				profile,
			},
		},
	})
	if (result === null) throw new Error(`Native test tool ${name} is unavailable`)
	return [{ role: "tool" as const, tool_call_id: callId, content: toolResultToText(result) }]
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

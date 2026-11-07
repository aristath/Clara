import type { AgentToolContextOptions } from "$lib/server/playbooks/agent-tool-context"
import type { ToolContext } from "$lib/server/tools/types"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import type { ToolPermissionScope } from "$lib/server/tools/permissions"
import { acknowledgeNativeTool } from "$lib/server/tools/jobs/service"
import { retainMcpGeneration, type MCPPoolLease } from "$lib/server/integrations/mcp-pool"
import { streamWithTools } from "$lib/server/llm/tool-loop"
import { resolvePlaybookCwd } from "$lib/server/core/workspace"
import { getPlaybook } from "$lib/server/playbooks/definitions"

export interface PlaybookAgentEffect {
	prompt: string
	systemPrompt?: string
	temperature?: number
	reasoningEffort?: string | null
	context: ToolContext & {
		agentRuntime: Pick<
			AgentToolContextOptions,
			"client" | "model" | "mcpHandles" | "playbookCwd" | "reasoningEffort" | "reasoningSettings"
		>
	}
	scope?: ToolPermissionScope
}

/** The retained M4 model call uses M3.1's Go loop. Go's registry prepares the
 * request and formats the result; this physical handle survives Core replacement.
 */
export async function playbookAgentEffect(
	effect: PlaybookAgentEffect,
	job: ToolJob,
	signal: AbortSignal,
	retain: (release: () => Promise<void>) => void,
) {
	signal.throwIfAborted()
	const runtime = effect.context.agentRuntime
	const leases: MCPPoolLease[] = []
	const publications: Pick<ToolJob, "name" | "callId" | "owner">[] = []
	retain(async () => {
		for (const publication of publications) await acknowledgeNativeTool(publication)
		await Promise.all(leases.map((lease) => lease.release()))
	})
	for (const handle of runtime.mcpHandles) {
		if (!handle.generation) throw new Error("Selected MCP connection is unavailable")
		leases.push(retainMcpGeneration(handle.generation))
	}
	const toolContext = {
		...effect.context,
		agentRunner: undefined,
		signal,
		permissionScope: effect.scope,
		parentJobId: job.id,
		invocation: { callId: job.callId, owner: job.owner },
		publications,
	}
	const playbookId = effect.context.playbookId
	let result = ""
	const toolsSeen: string[] = []
	for await (const chunk of streamWithTools(runtime.client, runtime.model, effect.prompt, runtime.mcpHandles, {
		systemPrompt: effect.systemPrompt,
		temperature: effect.temperature,
		reasoningEffort: effect.reasoningEffort,
		signal,
		toolCtx: toolContext,
		toolPermissionScope: effect.scope,
		workspace: job.owner.workspace,
		playbookId,
		playbookCwd: runtime.playbookCwd,
		playbookCwdResolver: (id) =>
			id === playbookId ? runtime.playbookCwd : resolvePlaybookCwd(id, getPlaybook(id)?.cwd),
	})) {
		if (chunk.kind === "tool-call") toolsSeen.push(chunk.name)
		else if (chunk.kind === "done") result = chunk.result
	}
	return { result, toolsSeen }
}

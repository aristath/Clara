import type { ToolCatalogItem } from "$lib/types/tools"
import { isInnerProfile } from "@clara/shared"
import type OpenAI from "openai"
import { loadSettings } from "../core/settings"
import { releaseGpuForMedia } from "../integrations/subconcious"
import { automationTools } from "./automations"
import { autonomyTools } from "./autonomy"
import { chatTools } from "./chat"
import { chatFileTools } from "./chat-files"
import { contentTools } from "./content"
import { callContextualTool } from "./contextual"
import { cookingTools } from "./cooking"
import { displayTools } from "./display"
import { documentationTools } from "./docs"
import { eventTools } from "./events"
import { toolExecutionPolicy } from "./execution-policy"
import { filesystemTools } from "./filesystem"
import { followUpTools } from "./follow-up"
import { imageTools } from "./images"
import { innerVoiceTools } from "./inner-voice"
import { toolJobTools } from "./jobs"
import { lightingTools } from "./lighting"
import { loopTools } from "./loops"
import { mediaTools } from "./media"
import { prepareBuiltinArguments, toolContextData, toolRegistry } from "./native-registry.ts"
import { notificationTools } from "./notifications"
import { assertToolAllowed } from "./permissions"
import { playbookTools } from "./playbooks"
import { presenceTools } from "./presence"
import { recognitionTools } from "./recognition"
import { scratchpadTools } from "./scratchpad"
import { shellTools } from "./shell"
import { soundTools } from "./sounds"
import { speechTools } from "./speech"
import { subconciousTools } from "./subconcious"
import { subconsciousTopicTools } from "./subconscious-topics"
import { todoTools } from "./todos"
import { type BuiltinTool, type ToolContext, type ToolResult } from "./types"
import { videoTools } from "./videos"
import { workingMemoryTools } from "./working-memory"

export type { AgentRunOpts, BuiltinTool, ToolContext, ToolResult } from "./types"

const tools: BuiltinTool[] = [
	...followUpTools,
	...autonomyTools,
	...subconsciousTopicTools,
	...innerVoiceTools,
	...presenceTools,
	...loopTools,
	...lightingTools,
	...displayTools,
	...toolJobTools,
	...filesystemTools,
	...documentationTools,
	...scratchpadTools,
	...workingMemoryTools,
	...shellTools,
	...contentTools,
	...cookingTools,
	...subconciousTools,
	...automationTools,
	...eventTools,
	...todoTools,
	...notificationTools,
	...chatTools,
	...chatFileTools,
	...playbookTools,
	...imageTools,
	...videoTools,
	...mediaTools,
	...speechTools,
	...soundTools,
	...recognitionTools,
]

const toolByName = buildToolIndex(tools)

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	return toolRegistry("definitions", { context: toolContextData(ctx) })
}

export function getBuiltinToolCatalog(
	ctx?: ToolContext,
	definitions = getBuiltinToolDefinitions(ctx),
): ToolCatalogItem[] {
	return toolRegistry("catalog", { definitions })
}

export async function callBuiltinTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext,
): Promise<string | ToolResult | null> {
	if (ctx?.profile && isInnerProfile(ctx.profile))
		assertToolAllowed({ profile: ctx.profile, sessionId: ctx.sessionId, settings: await loadSettings() }, name)
	const tool = toolByName.get(name)
	if (tool) {
		if (toolExecutionPolicy(name).resource === "gpu") await releaseGpuForMedia(ctx?.signal)
		return await tool.execute(prepareBuiltinArguments(name, args, ctx), ctx)
	}
	return callContextualTool(name, prepareBuiltinArguments(name, args, ctx), ctx)
}

function buildToolIndex(toolList: BuiltinTool[]): Map<string, BuiltinTool> {
	const index = new Map<string, BuiltinTool>()
	for (const tool of toolList) {
		if (index.has(tool.name)) throw new Error(`Duplicate builtin tool registered: ${tool.name}`)
		index.set(tool.name, tool)
	}
	return index
}

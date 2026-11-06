import type { ContextTemplateSource, ResolvedAgent, Settings } from "@clara/shared"
import type { Skill } from "../instructions/skills"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import type { ToolExposure } from "./tool-exposure"
import type { ContextValues } from "./context-template"
import { ContextTemplateError } from "./context-template"
import {
	rollingContext,
	selectContext,
	contextSelectionOptions,
	decodeContextSelection,
	type ContextSelection,
} from "./rolling-context"
import { contextCall } from "./context-engine"
import { contextOwner } from "./context-owner"
import { chatStore } from "./file-store"
import type OpenAI from "openai"
import { tagMessageReference, type MessageReference } from "./message-projection"
import type { Recollection } from "./related-memories"

export interface SystemContextInput {
	kind?: "chat" | "tool"
	newThought?: boolean
	followUp?: boolean
	settings: Settings
	workspace: string
	sessionId?: string
	agent?: ResolvedAgent | null
	forcedSkill?: Skill | null
	additionalSystemPrompt?: string
	lease?: MCPPoolLease
	exposure?: ToolExposure
	signal?: AbortSignal
	toolsEnabled?: boolean
	playbookId?: string
	playbookCwd?: string
	workingMemory?: string | null
	/** Entries already removed before this request's final selection. */
	omittedMessages?: number
}

export interface SystemContextSnapshot {
	template: { text: string; source: ContextTemplateSource }
	values?: ContextValues
	topic?: string
	images?: string
	compactImages?: string
	omittedMessages?: number
	newThought?: boolean
}
export interface SystemContextFrame {
	snapshot: SystemContextSnapshot
	template: ContextTemplateSource
	newThought?: string
	runtime?: (omittedMessages?: number) => string
	render: (omittedMessages?: number) => string
	compactImages?: (omittedMessages?: number) => string
}

export function createSystemContextFrame(snapshot: SystemContextSnapshot): SystemContextFrame {
	const render = (part: string, omitted = 0, compact = false) =>
		contextCall<string>("system-context-render", [snapshot, part, omitted, compact])
	return {
		snapshot,
		template: snapshot.template.source,
		newThought: snapshot.newThought ? render("newThought") : undefined,
		runtime: (omitted = 0) => render("runtime", omitted),
		render: (omitted = 0) => render("header", omitted),
		compactImages: snapshot.compactImages ? (omitted = 0) => render("header", omitted, true) : undefined,
	}
}

/** Shared by chats, continuations, previews and tool/Playbook model requests. */
export async function prepareSystemContext(input: SystemContextInput): Promise<SystemContextFrame> {
	const names = (definitions: OpenAI.Chat.ChatCompletionTool[] = []) =>
		definitions.flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
	try {
		const snapshot = await contextOwner<SystemContextSnapshot>(
			{
				...input,
				op: "system-context",
				directory: chatStore().directory,
				lease: undefined,
				exposure: undefined,
				signal: undefined,
				permissionScope: input.exposure?.permissionScope,
				visibleTools: names(input.exposure?.visibleTools()),
				availableTools: names(input.exposure?.availableDefinitions?.()),
				discoveryToolNames: input.exposure?.discoveryToolNames?.() ?? [],
				mcpHandles: input.lease?.handles?.() ?? [],
			},
			input.signal,
		)
		return createSystemContextFrame(snapshot)
	} catch (error) {
		if (
			error instanceof Error &&
			/^(Invalid context template|Cannot read (default )?context template)/.test(error.message)
		)
			throw new ContextTemplateError(error.message, { cause: error })
		throw error
	}
}

/** Render and select together so template prose participates in the final token budget. */
export function projectSystemContext(
	frame: SystemContextFrame,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	options: Parameters<typeof rollingContext>[1],
) {
	return selectContext("system-context-project", messages, options, frame.snapshot)
}

/** The native owner selects sources, recalls and reselects in one operation. */
export async function selectSystemContext(
	frame: SystemContextFrame,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	options: Parameters<typeof rollingContext>[1],
	recall: {
		sessionId?: string
		settings?: Settings
		retrieveMemories?: boolean
		refreshObservations?: boolean
		recallState?: unknown
	} = {},
	signal?: AbortSignal,
) {
	const selected = await contextOwner<
		ContextSelection & {
			appended: OpenAI.Chat.ChatCompletionMessageParam[]
			appendedReferences: MessageReference[]
			recollections: [number, Recollection[]][]
			recallState?: unknown
		}
	>(
		{
			op: "select-context",
			frame: frame.snapshot,
			messages,
			options: contextSelectionOptions(messages, options),
			directory: chatStore().directory,
			...recall,
		},
		signal,
	)
	const source = [
		...messages,
		...selected.appended.map((message, index) => tagMessageReference(message, selected.appendedReferences[index])),
	]
	return { ...decodeContextSelection(source, selected), recallState: selected.recallState }
}

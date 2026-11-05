import { permittedTools } from "../tools/permissions"
import { isLegacyMemory } from "../memory/active"
import { readTopic } from "../autonomy/topics"
import { llmString } from "../llm/strings"
import { resolveChatCompaction } from "@clara/shared"
import type { ContextTemplateSource, ResolvedAgent, Settings } from "@clara/shared"
import { loadIdentity } from "../core/identity"
import type { Skill } from "../instructions/skills"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import { formatEventContext } from "../events/context"
import { memoryVocabularyContext } from "../memory/vocabulary-context"
import { roomContext } from "../presence/context"
import { imageCatalogContext, readImageRecipe } from "../integrations/image-recipes"
import { soundCatalogContext } from "../integrations/sound-library"
import { chatStore } from "./file-store"
import { parseAutonomySessionMetadata, isInnerThoughtMetadata, parseWorkerSessionMetadata } from "./internal-sessions"
import { loadInnerInstructions } from "../inner-voice/instructions"
import { chatVoiceSettings, type VoiceSession } from "./voice-settings"
import type { ToolExposure } from "./tool-exposure"
import { loadContextTemplate, type ContextValues } from "./context-template"
import { todoContext } from "../todos/context"
import { rollingContext } from "./rolling-context"
import type OpenAI from "openai"
import { runtimeData } from "@clara/shared"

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

export interface SystemContextFrame {
	template: ContextTemplateSource
	/** Editable NEW_THOUGHT section, placed after history on every generation in this run. */
	newThought?: string
	/** Editable current state, replaced after history on every model request. */
	runtime?: (omittedMessages?: number) => string
	/** Re-budgeting uses the same template and provider snapshot. */
	render: (omittedMessages?: number) => string
	/** Complete selection index for contexts that cannot fit the detailed catalog. */
	compactImages?: (omittedMessages?: number) => string
}

/** Shared by chats, continuations, previews and tool/Playbook model requests. */
export async function prepareSystemContext(input: SystemContextInput): Promise<SystemContextFrame> {
	const chat = input.kind !== "tool"
	const session = chat && input.sessionId ? chatStore().session(input.sessionId) : null
	const autonomy = parseAutonomySessionMetadata(session?.meta)
	const innerThought = isInnerThoughtMetadata(session?.meta)
	const worker = parseWorkerSessionMetadata(session?.meta)
	const mode =
		innerThought || worker?.system.profile === "inner_thought"
			? "subconscious"
			: autonomy?.system.autonomyKind === "generic" || worker?.system.profile === "inner_autonomy"
				? "autonomy"
				: "chat"
	const template = loadContextTemplate(undefined, undefined, mode)
	const tools = input.toolsEnabled !== false
	const scope = input.exposure?.permissionScope
	const permitted = new Set(permittedTools(scope, ["todo_query", "conversation_memory_read"]))
	const todosAvailable = chat && permitted.has("todo_query")
	const workingMemoryAvailable =
		(Boolean(input.sessionId) || Boolean(scope?.sessionId) || Boolean(input.workingMemory)) &&
		permitted.has("conversation_memory_read")
	const values: ContextValues = {
		IS_CHAT: chat,
		LEGACY_MEMORY: tools && isLegacyMemory(input.settings),
		SONGYA_MEMORY: tools && !isLegacyMemory(input.settings),
		PRIVATE_WORKER: !!worker && mode !== "chat",
		NEW_THOUGHT: chat && input.newThought === true,
		FOLLOW_UP: chat && input.newThought === true && input.followUp === true,
		RUNTIME_CONTEXT: true,
		TODOS_AVAILABLE: todosAvailable,
		EVENTS_AVAILABLE: chat,
		WORKING_MEMORY_AVAILABLE: workingMemoryAvailable,
		TOOLS_ENABLED: tools,
		SPEECH_AVAILABLE:
			tools &&
			!!input.exposure
				?.availableDefinitions?.()
				.some((d) => d.type === "function" && d.function.name === "generate_speech"),
		WORKSPACE: input.workspace,
		ADDITIONAL_INSTRUCTIONS: input.additionalSystemPrompt?.trim() ?? "",
		DISCOVERY_TOOL_NAMES: JSON.stringify(tools ? (input.exposure?.discoveryToolNames?.() ?? []) : []),
		MEMORY_TAXONOMIES: tools ? ((await memoryVocabularyContext(input.settings, input.signal)) ?? "") : "",
		PLAYBOOK_ID: input.playbookId ?? "",
		PLAYBOOK_CWD: input.playbookCwd ?? "",
		WORKING_MEMORY: input.workingMemory ?? "",
	}
	let imageContext = ""
	let compactImageContext = ""
	if (
		tools &&
		input.exposure
			?.visibleTools()
			.some((tool) => tool.type === "function" && ["generate_image", "edit_image"].includes(tool.function.name))
	) {
		try {
			const catalog = readImageRecipe()
			imageContext = imageCatalogContext(catalog)
			compactImageContext = imageCatalogContext(catalog, true)
		} catch (error) {
			imageContext = `Image catalog needs repair: ${error instanceof Error ? error.message : String(error)}`
			console.warn(imageContext)
		}
	}
	let topicContext = ""
	if (chat) {
		const identity = loadIdentity(undefined, mode)
		if (
			tools &&
			input.exposure
				?.availableDefinitions?.()
				.some((d) => d.type === "function" && d.function.name === "play_sfx")
		) {
			try {
				values.SOUND_CATALOG = soundCatalogContext()
			} catch (error) {
				console.warn(
					"sound catalog context lookup skipped:",
					error instanceof Error ? error.message : String(error),
				)
			}
		}
		Object.assign(values, {
			SOUL: identity.soul.trim() ? identity.soul : "",
			USER: mode === "chat" && identity.user.trim() ? identity.user : "",
			SESSION_ID: input.sessionId ?? "",
			RECENT_MESSAGES: resolveChatCompaction(input.settings.chatCompaction).recentMessages,
			AGENT_INSTRUCTIONS: input.agent?.systemPrompt ?? "",
			SKILL: input.forcedSkill?.content ?? "",
			SKILL_NAME: input.forcedSkill?.name ?? "",
			USER_AUTONOMY: autonomy?.system.autonomyKind === "user",
			VOICE_PREFERENCES: session
				? JSON.stringify(chatVoiceSettings({ ...session, id: input.sessionId } as VoiceSession))
				: "",
			MEMORY_ENABLED: input.settings.memoryContext?.enabled !== false,
			TODOS: todosAvailable ? todoContext() : "",
			ROOM: await roomContext(input.lease, input.settings.presenceContextMessages),
		})
		if (innerThought) values.INNER_THOUGHT = loadInnerInstructions()
		if (autonomy?.system.autonomyKind === "generic") {
			if (autonomy.system.topic !== undefined) {
				const content = readTopic(autonomy.system.topic)
				if (content !== null)
					topicContext = llmString("autonomy.topic.context", { name: autonomy.system.topic, content })
			}
		}
		try {
			values.EVENTS = (await formatEventContext()) ?? ""
		} catch (error) {
			console.warn("event context lookup skipped:", error instanceof Error ? error.message : String(error))
		}
	}
	const render = (omittedMessages: number, images: string) =>
		[
			template.render({ ...values, OMITTED_MESSAGES: (input.omittedMessages ?? 0) + omittedMessages }),
			topicContext,
			images,
		]
			.filter(Boolean)
			.join("\n\n")
	return {
		template: template.source,
		newThought: input.newThought ? template.render(values, "newThought") : undefined,
		runtime: (omittedMessages = 0) =>
			template.render({ ...values, OMITTED_MESSAGES: (input.omittedMessages ?? 0) + omittedMessages }, "runtime"),
		render: (omittedMessages = 0) => render(omittedMessages, imageContext),
		compactImages: compactImageContext
			? (omittedMessages = 0) => render(omittedMessages, compactImageContext)
			: undefined,
	}
}

/** Render and select together so template prose participates in the final token budget. */
export function projectSystemContext(
	frame: SystemContextFrame,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	options: Parameters<typeof rollingContext>[1],
) {
	const index = messages.findIndex((message) => message.role === "system")
	// Each selected request owns its header; later generations cannot mutate a
	// prior captured/request snapshot through a shared message object.
	messages = messages.map((message, at) => (at === index ? { ...message } : message))
	const runtime: OpenAI.Chat.ChatCompletionMessageParam | undefined = frame.runtime
		? { role: "system", name: "clara_runtime", content: "" }
		: undefined
	const control: OpenAI.Chat.ChatCompletionMessageParam | undefined = frame.newThought
		? { role: "system", name: "clara_control", content: frame.newThought }
		: undefined
	const header = messages[index]
	if (!header) throw new Error("Context template requires a leading system message")
	let omitted = 0
	let compactImages = false
	for (let step = 0; step <= messages.length + 2; step++) {
		header.content = compactImages ? frame.compactImages!(omitted) : frame.render(omitted)
		const currentState = frame.runtime?.(omitted)
		if (runtime && currentState) runtime.content = runtimeData({ kind: "context_state", content: currentState })
		let selected: ReturnType<typeof rollingContext>
		try {
			selected = rollingContext(
				[...messages, ...(runtime && currentState ? [runtime] : []), ...(control ? [control] : [])],
				{
					...options,
					protectedMessages: [...(options.protectedMessages ?? []), ...(runtime ? [runtime] : [])],
				},
			)
		} catch (error) {
			if (
				!compactImages &&
				frame.compactImages &&
				error instanceof Error &&
				error.message === "System instructions, tools and the current request exceed the rolling context budget"
			) {
				compactImages = true
				continue
			}
			throw error
		}
		if (selected.omittedMessages === omitted)
			return {
				...selected,
				sourceMessages: selected.sourceMessages.filter((message) => message !== control && message !== runtime),
			}
		omitted = selected.omittedMessages
	}
	throw new Error("Context template omission notice did not stabilize")
}

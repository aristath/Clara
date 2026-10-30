import type { ChatBrain } from "./chat-brain.ts"
import type { ShortcodeReceipt } from "./shortcodes.ts"
import { isSpeechSettings, type SpeechSettings } from "./speech.ts"
export type MessageRole = "user" | "assistant"
export type ReactionType = "heart" | "thumbs_up" | "thumbs_down"
export interface VoiceTranscription {
	deviceId: string
	label: string
	text: string
	error?: string
}
export interface TextPart {
	type: "text"
	text: string
	/** Spoken input remains text; this records its transcription provenance. */
	source?: "speech"
	transcriptions?: VoiceTranscription[]
}
export interface ImagePart {
	type: "image"
	assetId: string
	mimeType: string
	filename: string
	url?: string
	alt?: string
	width?: number | null
	height?: number | null
	sizeBytes?: number | null
	source?: "upload" | "camera" | "generated" | "tool"
}
export interface AudioPart {
	type: "audio"
	assetId: string
	mimeType: string
	filename: string
	url?: string
	transcript?: string
	sizeBytes?: number | null
	source?: "generated" | "tool"
	/** Generated speech stores its choices with this message. */
	speech?: SpeechSettings
}
export interface VideoPart extends Omit<ImagePart, "type"> {
	type: "video"
}
export interface ToolCallPart {
	/** Original inline expression, fixed recipe version, and deterministic recovery notes. */
	shortcode?: {
		name: string
		revision: string
		raw: string
		notes: string[]
		visible?: boolean
		continue_on_result?: boolean
	}
	type: "tool_call"
	/** Provider tool-call id; pairs with the matching ToolResultPart. */
	id: string
	name: string
	args: unknown
}
export interface ToolResultPart {
	/** Runtime-owned origin and outcome; not a second assistant action. */
	shortcode?: ShortcodeReceipt
	type: "tool_result"
	/** Matches the id of the ToolCallPart this result answers. */
	id: string
	name: string
	result: string
	isError?: boolean
}
export interface ExternalContextPart {
	type: "external_context"
	/** Stable producer identifier, for example web_upload. */
	source: string
	/** User-facing provenance label, for example "Firefox". */
	label: string
	uri?: string
	mimeType?: string
	sizeBytes?: number | null
	text: string
	capturedAt: number
	/** External context is never allowed to promote itself to trusted input. */
	untrusted: true
}
export type ChatAttachmentPart = ImagePart | ExternalContextPart
export type MessagePart =
	| TextPart
	| ImagePart
	| AudioPart
	| VideoPart
	| ToolCallPart
	| ToolResultPart
	| ExternalContextPart
// version 1: text/image/audio only. version 2: may also carry tool_call/tool_result parts.
// version 3: may also carry explicitly untrusted external context.
export interface MessageContent {
	version: 1 | 2 | 3
	parts: MessagePart[]
}
export interface ChatMessage {
	role: MessageRole
	content: MessageContent
	id?: number
}
export type LocalChatMessage = ChatMessage & {
	/** Local-only rollback revision for rejecting history fetched before a retry. */
	streamRevision?: number
	/** Version of a completed public reply awaiting a viewport read receipt. */
	read_token?: string
	clientKey?: string
}
export interface Asset {
	id: string
	filename: string
	mimeType: string
	sizeBytes: number
	url: string
	width?: number | null
	height?: number | null
	source?: string | null
	createdAt?: number
	description?: string
	people?: string[]
	tags?: string[]
	nsfw?: boolean
	/** Clara-owned creative output included in the primary profile's library. */
	origin?: "clara-subconscious"
	readOnly?: boolean
	/** Saved generation inputs are available for a new variation. */
	canRegenerate?: boolean
}
export interface MediaLibraryDetails extends Asset {
	requestedPrompt: string | null
	generationPrompt: string | null
}
/** Editable library metadata, independent of generation provenance. */
export interface MediaUpdate {
	filename?: string
	description?: string
	people?: string[]
	tags?: string[]
	nsfw?: boolean
}
export type MediaKind = "image" | "audio" | "video" | "other"
export interface MediaLibraryOptions {
	/** Exact labels, case-insensitive; every requested label must match. */
	tags?: string[]
	nsfw?: boolean
	people?: string[]
	/** Optional preferences ranked by distinct matching tags, rather than required filters. */
	keywords?: string[]
	search?: string
	kind?: MediaKind | "all"
	source?: "all" | "generated" | "uploaded"
	limit?: number
	offset?: number
}
export interface MediaLibraryItem extends Asset {
	matched_keywords?: string[]
	match_count?: number
}
export interface MediaLibraryPage {
	items: MediaLibraryItem[]
	total: number
	sizeBytes: number
}
export interface ClaraStatus {
	text: string
	updatedAt: number
}
export type VoiceListeningMode = "disabled" | "wake" | "always-on"
/** Ephemeral microphone state, separate from chat messages and saved drafts. */
export interface VoiceListenerStatus {
	phase: "disabled" | "starting" | "listening" | "recording" | "transcribing" | "paused" | "error"
	partial: string
	error: string
	owned: boolean
	sessionId: string | null
	clientId: string | null
	mode: VoiceListeningMode | null
	utteranceId: string | null
	wakeDetected: boolean
	warning?: string
}
export interface SessionRow {
	/** True when this profile has unseen completed public replies. */
	unread?: boolean
	history_error?: string
	id: string
	name: string
	created_at: number
	updated_at: number
	agent_id: string | null
	archived_at?: number | null
	latest_message?: string | null
	listening_mode?: VoiceListeningMode
	advanced_tools_enabled?: boolean
	/** Per-chat override; null follows the configured default. */
	reasoning_effort?: string | null
	/** Model choice for this conversation; old chats default to normal. */
	chat_brain?: ChatBrain
	private: boolean
	locked: boolean
}
export type Session = SessionRow
export interface Message {
	/** Present only for an unread, completed public reply. */
	read_token?: string
	id: number
	/** Idempotent send receipt, when this message came through the chat queue. */
	request_id?: string
	session_id: string
	role: MessageRole
	content: MessageContent
	created_at: number
}
/** Canonical history returned by a committed replacement; no follow-up read is required. */
export interface ChatHistoryReplacement {
	ok: true
	messages: Message[]
	reactions: Record<number, ReactionType>
}
/** Change only one text part, retaining tool/media parts and checking for concurrent edits. */
export interface AssistantTextEdit {
	partIndex: number
	expectedText: string
	text: string
}
export interface AgentConfig {
	id: string
	name: string
	description: string
	temperature?: number
	skills: string[]
}
export interface ResolvedAgent extends AgentConfig {
	systemPrompt: string
}
export interface SkillRecord {
	id: string
	name: string
	description: string
	content: string
	source: "core" | "overlay"
	disabled?: boolean
	hasCore?: boolean
	hasOverlay?: boolean
}
export interface SkillInput {
	name: string
	description: string
	content: string
	disabled?: boolean
}
export interface UserProfile {
	id: string
	label: string
}
export interface UserProfileDetails extends UserProfile {
	pinConfigured: boolean
}
export interface AuthStatus {
	canInspectSubconscious?: boolean
	authenticated: boolean
	activeUserId: string | null
	users: UserProfile[]
}
export interface Identity {
	soul: string
	soulDefinition?: SoulDefinition
	user: string
	versions?: Record<IdentityTarget, number>
	nextVersions?: Record<IdentityTarget, number>
}
export interface IdentityEdit {
	soul?: string | SoulDefinition
	user?: string
	expectedVersions: Partial<Record<IdentityTarget, number>>
}
export type IdentityTarget = "soul" | "user"
export interface IdentityVersion {
	version: number
	content: string
	updatedAt: number
	soulDefinition?: SoulDefinition
}
export type SoulMode = "chat" | "subconscious" | "autonomy"
export interface SoulDefinition {
	modules: Record<string, string>
	compositions: Record<SoulMode, string[]>
}
/** Structured wall-clock date for a calendar event. Month is 1-based. */
export interface EventDateParts {
	year: number
	month: number
	day: number
	hour?: number
	minute?: number
	second?: number
	millisecond?: number
	/** IANA time-zone identifier for this wall-clock time, for example Europe/Athens. */
	timeZone?: string
}
export interface CalendarAnchor extends Omit<EventDateParts, "year"> {
	year?: number
}
export type CalendarDateInput = CalendarAnchor | string
export interface NativeEventSchedule {
	inclusionRules?: Record<string, unknown>[]
	additionalDates?: EventDateParts[]
	excludedDates?: EventDateParts[]
	exclusionRules?: Record<string, unknown>[]
	exceptions?: { originalStart: number; replacement?: CalendarEventInput | null }[]
}
export interface CalendarEvent extends NativeEventSchedule {
	id: number
	title: string
	description: string
	allDay: boolean
	at: CalendarAnchor
	duration: string
	metadata: Record<string, unknown>
	recurrence: Record<string, unknown> | null
}
export interface CalendarEventInput extends Omit<NativeEventSchedule, "additionalDates" | "excludedDates"> {
	additionalDates?: CalendarDateInput[]
	excludedDates?: CalendarDateInput[]
	title: string
	description?: string
	allDay?: boolean
	at: CalendarDateInput
	duration?: string | null
	metadata?: Record<string, unknown>
	recurrence?: Record<string, unknown> | null
}
export type TodoPriority = "low" | "normal" | "high" | "urgent"
export interface TodoItem {
	id: number
	title: string
	description: string
	done: boolean
	priority: TodoPriority
	tags: string[]
	dependencyIds: number[]
	dueAt: EventDateParts | null
	metadata: Record<string, unknown>
	sortOrder: number
	createdAt: number
	updatedAt: number
	completedAt: number | null
	archivedAt: number | null
	recurrence: Record<string, unknown> | null
	recurrenceSeriesId: string | null
	recurrenceParentId: number | null
	recurrenceIndex: number
}
export interface TodoItemInput {
	title: string
	description?: string
	done?: boolean
	priority?: TodoPriority
	tags?: string[]
	dependencyIds?: number[]
	dueAt?: EventDateParts | string | null
	metadata?: Record<string, unknown>
	sortOrder?: number | null
	archived?: boolean
	recurrence?: Record<string, unknown> | null
}
export type AutomationAuthority = "observation" | "recommendation" | "preparation" | "confirmation" | "execution"
export interface AutomationDateParts {
	year: number
	month: number
	day: number
	hour?: number
	minute?: number
	second?: number
	timeZone?: string
}
export type AutomationTrigger =
	| {
			kind: "time"
			at: AutomationDateParts
			recurrence?: Record<string, unknown> | null
	  }
	| {
			kind: "calendar"
			event: "created" | "updated" | "deleted" | "starting"
			minutesBefore?: number
			query?: string
	  }
	| {
			kind: "todo"
			event: "created" | "updated" | "completed" | "reopened" | "due"
			minutesBefore?: number
			todoId?: number
			tags?: string[]
	  }
	| {
			kind: "clara"
			eventTypes: string[]
	  }
export type AutomationActionInput =
	| {
			kind: "record"
	  }
	| {
			kind: "notify"
			title: string
			body: string
	  }
	| {
			kind: "todo_create"
			title: string
			description?: string
			tags?: string[]
	  }
	| {
			kind: "ask_clara"
			prompt: string
	  }
export type AutomationAction = AutomationActionInput
export interface AutomationRuleInput {
	name: string
	trigger: AutomationTrigger
	action: AutomationActionInput
	authority: AutomationAuthority
	enabled?: boolean
	cooldown_minutes?: number
	retention_days?: number
}
export interface AutomationRule extends Omit<AutomationRuleInput, "action"> {
	id: string
	action: AutomationAction
	enabled: boolean
	cooldown_minutes: number
	retention_days: number
	created_by: string
	created_at: number
	updated_at: number
	revision: number
	archived_at: number | null
	last_fired_at: number | null
}
export interface AutomationRun {
	id: string
	rule_id: string
	rule_name: string
	rule_revision: number
	trigger_event_id: string
	trigger_kind: AutomationTrigger["kind"]
	authority: AutomationAuthority
	status:
		| "observed"
		| "recommended"
		| "prepared"
		| "pending_confirmation"
		| "pending_execution"
		| "executed"
		| "denied"
		| "skipped"
		| "failed"
		| "cancelled"
	created_at: number
	completed_at: number | null
	result: Record<string, unknown> | null
	error: string | null
}
/** A Core-owned calendar projection. Todos remain todos; this only gives every
 * dated item a common, read-only shape for calendar surfaces. */
export interface CalendarEntry {
	isException?: boolean
	endAt: EventDateParts
	startEpochMs: number
	endEpochMs: number
	originalStartEpochMs: number
	id: string
	kind: "event" | "todo"
	sourceId: number
	title: string
	description: string
	allDay: boolean
	at: EventDateParts
	/** Original series anchor when `at` is a projected recurring occurrence. */
	seriesAt?: CalendarAnchor
	duration: string
	metadata: Record<string, unknown>
	recurrence: Record<string, unknown> | null
	/** True when this row belongs to a recurring series. */
	recurring: boolean
	done: boolean
	blocked: boolean
	priority: TodoPriority | null
	tags: string[]
}
export interface AutonomyMomentSettings {
	enabled: boolean
	intervalMs: number
	minIdleMs: number
}
export type AutonomySettings = Record<"generic" | "user", AutonomyMomentSettings>
export const MCP_SERVER_TITLE_MAX_LENGTH = 120
export const MCP_SERVER_DESCRIPTION_MAX_LENGTH = 500
export interface MCPServerConfig {
	/** Optional tools_list capability group; defaults to the source group. */
	group?: string
	name: string
	title?: string
	description?: string
	transport?: "stdio" | "http" | "http-adapter"
	command?: string
	args?: string[]
	/** Process inputs stored in settings JSON, for external MCP servers. */
	env?: Record<string, string>
	url?: string
	headers?: Record<string, string>
}
export type ToolPermissionProfileId = "chat" | "playbooks" | "inner_thought" | "inner_autonomy"
export type ToolPermissionValue = "allow" | "deny"
export interface ToolPermissionProfileOption {
	id: ToolPermissionProfileId
	label: string
	description: string
}
export interface ToolPermissionProfileSettings {
	default: ToolPermissionValue
	tools: Record<string, ToolPermissionValue>
	shortcodes?: Record<string, ToolPermissionValue>
}
export interface ToolPermissionsSettings {
	profiles: Partial<Record<ToolPermissionProfileId, ToolPermissionProfileSettings>>
}
export interface ToolIntentGuardSettings {
	enabled: boolean
	preTurnPhrases: string[]
	postTurnPhrases: string[]
	preTurnNotice: string
	postTurnNotice: string
}
export interface ToolCatalogItem {
	name: string
	description: string
	descriptionSource?: "clara" | "mcp" | "fallback"
	category: string
	source: "builtin" | "mcp"
	serverName?: string
}
export interface ToolCatalogResponse {
	shortcodes?: {
		name: string
		description: string
	}[]
	profiles: ToolPermissionProfileOption[]
	tools: ToolCatalogItem[]
	mcp?: {
		ok: boolean
		error?: string
	}
}
export const DEFAULT_URL_SUMMARIZER_BASE_URL = "http://127.0.0.1:8890"
export const DEFAULT_BROWSER_SEARCH_BASE_URL = "http://127.0.0.1:8891"
export const DEFAULT_PRESENCE_CONTEXT_MESSAGES = 5
export interface DeviceSettings {
	/** Shared context ceiling; 0 uses the selected model's advertised capacity. */
	contextSize?: number
	memoryContext?: {
		enabled?: boolean
		user?: {
			limit?: number
			minScore?: number
		}
		assistant?: {
			limit?: number
			minScore?: number
		}
		timeoutMs?: number
	}
	/** Router alias/model used for private inner thinking. */
	innerVoiceModel?: string
	/** Number of latest saved presence entries to include in model context; 0 excludes entries. */
	presenceContextMessages?: number
	chatCompaction?: import("./chat-compaction.ts").ChatCompactionSettings
	/** Host CPU wake detector. The server assigns userId when a chat is selected. */
	wakeWord?: {
		enabled: boolean
		phrase: string
		sessionId: string
		threshold: number
		userId?: string
		mode?: "wake" | "always-on"
	}
	/** Stable host PulseAudio/PipeWire sink name; empty uses the system default. */
	audioOutputDevices?: string[]
	/** Stable host microphone source name; empty follows the system default. */
	audioInputDevices?: string[]
	/** Automatically play newly generated speech on Clara's host. Defaults to true. */
	audioAutoPlay?: boolean
	/** Host speech playback gain, 0–1. Defaults to 1. */
	speechVolume?: number
	/** Host breathing playback gain, 0–1. Defaults to 0.25. */
	breathingVolume?: number
	llmBaseUrl: string
	llmApiKey: string
	defaultModel: string
	/** Configured model effort labels; [] omits reasoning_effort from requests. */
	reasoningLevels?: string[]
	defaultReasoningEffort?: string
	urlSummarizerBaseUrl?: string
	browserSearchBaseUrl?: string
	activityHeartbeatMs?: number
	mcpServers: MCPServerConfig[]
	toolPermissions?: ToolPermissionsSettings
	toolIntentGuard?: ToolIntentGuardSettings
	autonomy?: AutonomySettings
	/** Daily soul update job. Absent = enabled; only an explicit `enabled: false` disables it. */
	soulUpdate?: {
		enabled?: boolean
	}
	memoryStore?: {
		revisionPrompt?: string
		reviewPrompt?: string
		userId?: string
		collectionName?: string
		embeddingModel?: string
		embeddingBaseUrl?: string
		embeddingApiKey?: string
		embeddingDims?: number
		duplicateThreshold?: number
	}
}
/** Availability of the existing tunnel's authenticated web origin. */
export interface MobileAccessStatus {
	enabled: boolean
	host: string | null
	port: number | null
}
/** A paired web-wrapper device (token is never exposed over the web API). */
export interface MobileDevice {
	id: number
	label: string
	user: string
	pubkey: string
	createdAt: number
	lastSeen: number | null
	revoked: boolean
}
export interface UserPreferences {
	workspace: string
	/** Owned breathing WAV filename or sfx:NAME; empty disables idle breathing. */
	defaultBreathingPreset?: string
}
export interface Settings extends DeviceSettings, UserPreferences {}
export interface ModelTemplateDocument {
	model: string
	template: string
	enabled: boolean
	revision: string
	path: string
	original: string | null
	supported: boolean
}
export interface ModelTemplateInventory {
	models: {
		id: string
		name: string
		supported: boolean
	}[]
	document: ModelTemplateDocument | null
}
export type StepOutputType = "text" | "json"
export type StepType = "prompt" | "magi" | "shell" | "tool" | "orchestrator"
export type StepResumePolicy = "auto" | "idempotent" | "non_resumable"
export type StepConfig =
	| {
			prompt: string
			outputType?: StepOutputType
	  }
	| {
			command: string
			cwd?: string
			outputType?: StepOutputType
	  }
	| {
			tool: string
			args?: Record<string, unknown>
			outputType?: StepOutputType
	  }
export interface PlaybookSchedulePolicy {
	staleAfterSeconds?: number
	runWhen?: "idle" | "immediate"
	priority?: number
}
export interface PlaybookStepBase {
	id: string
	label?: string
	dependsOn?: string[]
	timeout?: number
	resumePolicy?: StepResumePolicy
	idempotencyKey?: string
}
export interface PlaybookInlineStep extends PlaybookStepBase {
	type: "prompt" | "magi" | "shell" | "tool"
	config: StepConfig
}
export interface PlaybookConditionStep extends PlaybookStepBase {
	type: "condition"
	question: string
	yes: PlaybookStep[]
	no: PlaybookStep[]
}
export interface PlaybookLoopStep extends PlaybookStepBase {
	type: "loop"
	stepId?: string
	itemsFrom?: string
	parseAs: "lines" | "json-array"
	concurrency?: number
	body: PlaybookStep[]
}
export interface PlaybookUntilStep extends PlaybookStepBase {
	type: "until"
	condition?: string
	stopStepId?: string
	stopPath?: string
	stopEquals?: string | number | boolean | null
	maxIterations: number
	body: PlaybookStep[]
}
export type PlaybookStep =
	| PlaybookInlineStep
	| PlaybookConditionStep
	| PlaybookLoopStep
	| PlaybookUntilStep
	| PlaybookOrchestratorStep
export interface PlaybookOrchestratorStep extends PlaybookStepBase {
	type: "orchestrator"
	file: string
}
export interface PlaybookDefinition {
	id: string
	name: string
	description?: string
	tags?: string[]
	/** Manual runs use the caller's user context when opted in; otherwise global Clara. */
	runAs?: "caller" | "global"
	/** Folder inputs whose contents must bypass tool-argument path expansion. */
	verbatimInputs?: string[]
	enabled: boolean
	schedule: string | null
	cwd?: string
	statePath?: string
	schedulePolicy?: PlaybookSchedulePolicy
	steps: PlaybookStep[]
	/** Server-internal absolute path to the playbook folder; stripped before serialization. */
	playbookDir?: string
	/**
	 * How the playbook is stored: a single markdown file or a multi-file folder
	 * (orchestrator). Derived from `playbookDir` at serialization time; the frontend
	 * branches on this instead of the (now-stripped) `playbookDir`.
	 */
	format?: "markdown" | "folder"
	invalid?: false
}
/** One editable file inside a folder-based playbook. */
export interface PlaybookFileInfo {
	/** Basename, e.g. "extract.md". */
	name: string
	/** Editor language hint, e.g. "shell" | "markdown" | "python" | "javascript" | "json" | "plaintext". */
	language: string
	/** playbook.js / playbook.json — cannot be renamed or deleted. */
	protected: boolean
	/** Whether the effective copy currently lives in the user override or core folder. */
	source: "user" | "core"
	size: number
}
/** Contents of a single folder-playbook file. */
export interface PlaybookFileContent {
	name: string
	content: string
	language: string
	source: "user" | "core"
}
/**
 * Partial update to a folder playbook's playbook.json metadata. Only provided fields are
 * changed; a `null` value deletes the key (unknown keys are preserved).
 */
export interface PlaybookMetaPatch {
	name?: string
	description?: string | null
	tags?: string[] | null
	runAs?: "caller" | "global" | null
	enabled?: boolean
	schedule?: string | null
	cwd?: string | null
	statePath?: string | null
	timeout?: number | null
	schedulePolicy?: PlaybookSchedulePolicy | null
}
export type InvalidPlaybookDefinition = Omit<PlaybookDefinition, "invalid"> & {
	invalid: true
	error: string
	source: "core" | "user"
}
export type PlaybookDefinitionEntry = PlaybookDefinition | InvalidPlaybookDefinition
export type PlaybookPayload = PlaybookDefinitionEntry & {
	markdown: string
}
export interface DefinitionLintResult {
	ok: boolean
	errors: string[]
	warnings: string[]
}
interface ExecutionEventScope {
	loopPath?: string
}
export type ExecutionEvent =
	| ({
			type: "node:start"
			id: string
			label: string
			summary?: string
	  } & ExecutionEventScope)
	| ({
			type: "node:waiting"
			id: string
			label: string
			reason: string
	  } & ExecutionEventScope)
	| ({
			type: "node:token"
			id: string
			text: string
			replace?: boolean
	  } & ExecutionEventScope)
	| ({
			type: "node:complete"
			id: string
			label: string
			output: string
	  } & ExecutionEventScope)
	| ({
			type: "node:skip"
			id: string
			label: string
	  } & ExecutionEventScope)
	| ({
			type: "node:warn"
			id: string
			label: string
			warning: string
	  } & ExecutionEventScope)
	| ({
			type: "node:error"
			id: string
			label: string
			error: string
	  } & ExecutionEventScope)
	| ({
			type: "magi:output"
			id: string
			label: string
			output: string
	  } & ExecutionEventScope)
	| {
			type: "done"
	  }
	| {
			type: "cancelled"
	  }
export interface PromptStepConfig {
	prompt: string
	outputType?: "text" | "json"
}
export interface ConditionStepConfig {
	question: string
}
export interface LoopStepConfig {
	stepId?: string
	itemsFrom?: string
	parseAs: "lines" | "json-array"
	concurrency?: number
}
export interface UntilStepConfig {
	condition?: string
	stopStepId?: string
	stopPath?: string
	stopEquals?: string | number | boolean | null
	maxIterations: number
}
export interface ShellStepConfig {
	command: string
	cwd?: string
	timeout?: number
	outputType?: "text" | "json"
}
export interface ToolStepConfig {
	tool: string
	args?: Record<string, unknown>
	outputType?: "text" | "json"
}
export interface ExecutionStepBase {
	id: string
	label: string
	timeout?: number
	resumePolicy?: "auto" | "idempotent" | "non_resumable"
	idempotencyKey?: string
}
export interface OrchestratorStepConfig {
	file: string
}
export type ExecutionStep =
	| (ExecutionStepBase & {
			type: "prompt"
			config: PromptStepConfig
	  })
	| (ExecutionStepBase & {
			type: "condition"
			config: ConditionStepConfig
			yes: ExecutionStep[]
			no: ExecutionStep[]
	  })
	| (ExecutionStepBase & {
			type: "loop"
			config: LoopStepConfig
			body: ExecutionStep[]
	  })
	| (ExecutionStepBase & {
			type: "until"
			config: UntilStepConfig
			body: ExecutionStep[]
	  })
	| (ExecutionStepBase & {
			type: "magi"
			config: PromptStepConfig
	  })
	| (ExecutionStepBase & {
			type: "shell"
			config: ShellStepConfig
	  })
	| (ExecutionStepBase & {
			type: "tool"
			config: ToolStepConfig
	  })
	| (ExecutionStepBase & {
			type: "orchestrator"
			config: OrchestratorStepConfig
	  })
export interface ExecutionTarget {
	id: string
	name: string
	cwd?: string
	statePath?: string
	playbookDir?: string
	steps: ExecutionStep[]
}
export type PlaybookRunStatus = "idle" | "running" | "done" | "error" | "cancelled"
export type PlaybookLiveStreamEvent =
	| ExecutionEvent
	| {
			type: "error"
			error: string
	  }
	| {
			type: "live-stream:truncated"
			dropped: number
	  }
	| {
			type: "live-stream:reset"
	  }
export interface PlaybookRunViewState {
	status: PlaybookRunStatus
	error: string
	log: string[]
	liveOutput: string
}
export interface PlaybookRunViewEffect {
	magiOutput?: {
		stepId: string
		label: string
		output: string
		timestamp: string
	}
}
export interface ChatContextUsage {
	model?: string
	requestIndex?: number
	promptTokens?: number
	completionTokens?: number
	totalTokens: number
}
export type ChatStreamEvent = (
	| {
			type: "retry"
			attempt: number
			content: MessageContent
	  }
	| {
			type: "text"
			text: string
	  }
	| {
			type: "notice"
			text: string
	  }
	| ToolCallPart
	| ToolResultPart
	| ImagePart
	| AudioPart
	| VideoPart
	| {
			type: "context"
			usage: ChatContextUsage
	  }
	| {
			type: "error"
			error: string
	  }
	// A queued steer message was delivered to the running turn. The run's assistant
	// message was split: `assistantMessageId` is the fresh row that subsequent text
	// events stream into, and `deliveredIds` are the persisted user message ids that
	// triggered the split.
	| {
			type: "steer"
			deliveredIds: number[]
			assistantMessageId: number
	  }
) & {
	eventIndex?: number
}
/** Public playbook values; the runtime JSON-encodes string arrays for its string environment. */
export type PlaybookInputValue =
	| string
	| number
	| boolean
	| null
	| PlaybookInputValue[]
	| {
			[key: string]: PlaybookInputValue
	  }
export type PlaybookInputs = Record<string, PlaybookInputValue>
export interface WorkItemSnapshot {
	id: string
	scheduleId: string
	playbookId: string
	runAsUserId: string
	title: string | null
	inputs: Record<string, string>
	dedupeKey: string | null
	priority: number
	reasoningEffort: string | null
	status: string
	eligibleAt: number
	claimedAt?: number | null
	startedAt?: number | null
	finishedAt?: number | null
	error?: string | null
	createdAt: number
	updatedAt: number
	ageMs?: number
	eligibleInMs?: number
}
export interface RunListItem {
	id: string
	kind: "chat" | "playbook"
	refId?: string | null
	title: string
	status: string
	createdAt?: number | null
	updatedAt?: number | null
	startedAt?: number | null
	finishedAt?: number | null
	error?: string | null
	summary?: string | null
}
export interface RunViewEvent {
	id: number
	runId?: string
	eventType: string
	payload: unknown
	createdAt: number
}
export interface RunDetail {
	reasoningEffort?: string | null
	run: RunListItem
	inputs?: Record<string, string>
	playbookHash?: string
	steps?: unknown[]
	events: RunViewEvent[]
}
export interface HealthResponse {
	llm?: {
		ok?: boolean
		models?: string[]
		modelContexts?: Record<string, number>
		[key: string]: unknown
	}
	[key: string]: unknown
}
export interface DiagnosticsResponse {
	now: number
	uptimeSeconds: number
	settings: {
		llmBaseUrl?: string
		defaultModel?: string | null
		contextSize?: number
		workspace?: string
		memoryContext?: DeviceSettings["memoryContext"] | null
	}
	llm?: {
		ok?: boolean
		models?: string[]
		error?: string
	}
	defaultModelCapabilities: {
		multimodal?: boolean
		contextWindow?: number | null
		tools?: boolean
	}
	playbooks?: {
		ok?: boolean
		count?: number
		invalid?: number
		error?: string
		errors?: {
			id: string
			error: string
		}[]
	}
	memory?: {
		context?: DeviceSettings["memoryContext"]
		reviewPlaybook?: {
			id?: string
			enabled?: boolean
			schedule?: string | null
		} | null
	}
	mcp?: {
		ok?: boolean
		configured?: number
		connected?: {
			name: string
			tools: number
		}[]
		error?: string
	}
	disk?: {
		ok?: boolean
		filesystem?: string
		used?: string
		available?: string
		capacity?: string
		mount?: string
		error?: string
	}
}
export interface ActivityEnvelope {
	seq: number
	ts: string
	type: string
	event: Record<string, unknown>
}
export interface WorkspaceFileEntry {
	name: string
	path: string
	type: "file" | "dir"
	sizeBytes: number | null
	updatedAt: string | null
	extension: string
	textLike: boolean
	image: boolean
}
export interface WorkspaceFileList {
	path: string
	parentPath: string | null
	entries: WorkspaceFileEntry[]
}
export interface WorkspaceFileContent {
	path: string
	name: string
	sizeBytes: number
	updatedAt: string
	extension: string
	mimeType: string
	textLike: boolean
	image: boolean
	content: string
	truncated: boolean
	readOnly: boolean
}
export type WorkspaceFileAction =
	| {
			action: "mkdir"
			path: string
	  }
	| {
			action: "file"
			path: string
			content?: string
	  }
	| {
			action: "rename"
			path: string
			nextPath: string
	  }
	| {
			action: "delete"
			path: string
	  }
export type MemoryValue =
	| {
			type: "text"
			text: string
	  }
	| {
			type: "number"
			number: number
	  }
	| {
			type: "boolean"
			boolean: boolean
	  }
	| {
			type: "reference"
			ref: string
	  }
	| {
			type: "time"
			time: {
				date?: string
				start?: string
				end?: string
				approximate?: boolean
				unknown?: boolean
				description?: string
			}
	  }
	| {
			type: "list"
			items: MemoryValue[]
	  }
export type MemoryTaxonomies = Record<string, MemoryValue[]>
export interface MemoryOriginalAccount {
	text: string
	source?: Record<string, unknown>
}
export interface MemoryRecord {
	hash?: string
	id: string
	content: string
	title?: string
	kind?: string
	taxonomies?: MemoryTaxonomies
	sources?: Record<string, unknown>[]
	originalAccounts?: MemoryOriginalAccount[]
	tags?: unknown
	metadata?: unknown
	created_at?: number | null
	updated_at?: number | null
	last_seen_at?: number | null
	salience?: number | null
	decay_lambda?: number | null
	version?: number | null
	relevance?: number | null
	similarity?: number | null
	score?: number | null
}
export interface MemoryRecallPreview {
	text: string
	role: "user" | "assistant"
	status: "ready" | "disabled" | "no_text" | "continuation"
	enabled: boolean
	limit: number
	minScore: number
	timeoutMs: number
	elapsedMs: number
	candidates: {
		id: string
		content: string
		title?: string
		score: number | null
		reason:
			| "included"
			| "below_threshold"
			| "duplicate"
			| "empty"
			| "no_score"
			| "outside_limit"
			| "disabled"
			| "continuation"
	}[]
}
export interface MemoryConfiguration {
	revisionPrompt?: string
	reviewPrompt?: string

	collections: {
		normal: string
	}
	defaults: {
		scope: string
		collection: string
		embedding: {
			model: string
			baseUrl: string
			dimensions: number
		}
	}
}
export interface MemoryStats {
	totalMemories: number
	recentMemories: number
	avgSalience?: string
	decayStats?: {
		total: number
		avgLambda: string
		minSalience: string
		maxSalience: string
	}
	source: string
	baseUrl?: string
	dbPath?: string
	backend?: string
	duplicateThreshold?: number
	system?: {
		memoryUsage?: number
		heapUsed?: number
		heapTotal?: number
		uptime?: {
			seconds: number
			days: number
			hours: number
		}
	}
	config?: Record<string, unknown>
}
export interface MemoryListResult {
	items: MemoryRecord[]
	total: number
	source: string
}
export interface MemoryListOptions {
	query?: string
	filters?: Record<string, string | string[] | undefined>
	limit?: number
	offset?: number
}
export interface MemoryInput {
	title?: string
	kind?: string
	taxonomies?: MemoryTaxonomies
	originalAccount?: string | null
	content: string
	tags?: string[]
	metadata?: Record<string, unknown>
}
export interface MemoryUpdateInput {
	expectedHash: string
	title?: string
	kind?: string
	taxonomies?: MemoryTaxonomies
	originalAccount?: string | null
	content?: string
	tags?: string[]
	metadata?: Record<string, unknown>
}
export function textContent(text: string): MessageContent {
	return { version: 1, parts: text ? [{ type: "text", text }] : [] }
}
export function normalizeContent(value: unknown): MessageContent {
	if (typeof value === "string") return parseStoredContent(value)
	if (
		value &&
		typeof value === "object" &&
		Array.isArray(
			(
				value as {
					parts?: unknown
				}
			).parts,
		)
	) {
		const parts = normalizeParts(
			(
				value as {
					parts: unknown[]
				}
			).parts,
		)
		const hasExternalContext = parts.some((p) => p.type === "external_context")
		const hasToolParts = parts.some((p) => p.type === "tool_call" || p.type === "tool_result")
		return { version: hasExternalContext ? 3 : hasToolParts ? 2 : 1, parts }
	}
	return textContent("")
}
export function parseStoredContent(value: string): MessageContent {
	const trimmed = value.trim()
	if (trimmed.startsWith("{")) {
		try {
			return normalizeContent(JSON.parse(value))
		} catch {
			// Preserve malformed stored rows as visible text instead of dropping them.
		}
	}
	return textContent(value)
}
export function serializeContent(content: MessageContent | string): string {
	if (typeof content === "string") return JSON.stringify(textContent(content))
	return JSON.stringify(normalizeContent(content))
}
export function contentText(content: MessageContent): string {
	return content.parts
		.filter((part): part is TextPart => part.type === "text")
		.map((part) => part.text)
		.join("")
}
export function messageHasContent(content: MessageContent): boolean {
	return content.parts.some((part) => part.type !== "text" || part.text.trim().length > 0)
}
export function displayText(content: MessageContent): string {
	const parts = content.parts
		// Structured tool and external-context parts have dedicated disclosures in the UI.
		.filter((part) => part.type !== "tool_call" && part.type !== "tool_result" && part.type !== "external_context")
		.map((part) => {
			if (part.type === "text") return part.text
			// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- `||` intentionally falls through on an empty-string alt/filename to the next label source; `??` would keep "" and firstNonEmpty would trim the verbatim display label, both changing rendered output
			const label = (part.type === "image" ? part.alt : undefined) || part.filename || part.type
			return `[${part.type === "audio" ? "Audio" : part.type === "video" ? "Video" : "Image"}: ${label}]`
		})
	return parts.join("\n").trim()
}
function normalizeParts(parts: unknown[]): MessagePart[] {
	const normalized: MessagePart[] = []
	for (const part of parts) {
		if (!part || typeof part !== "object") continue
		const raw = part as Record<string, unknown>
		if (raw.type === "text") {
			normalized.push({
				type: "text",
				// eslint-disable-next-line @typescript-eslint/no-base-to-string -- intentional JS default coercion of a non-string `text` field; preserving the historical String() output (including "[object Object]") for malformed parts
				text: typeof raw.text === "string" ? raw.text : String(raw.text ?? ""),
				...(raw.source === "speech" ? { source: "speech" as const } : {}),
				...(raw.source === "speech" && Array.isArray(raw.transcriptions)
					? {
							transcriptions: raw.transcriptions.flatMap((item: unknown): VoiceTranscription[] => {
								if (!item || typeof item !== "object") return []
								const record = item as Record<string, unknown>
								if (
									typeof record.deviceId !== "string" ||
									typeof record.label !== "string" ||
									typeof record.text !== "string" ||
									(record.error !== undefined && typeof record.error !== "string")
								)
									return []
								return [
									{
										deviceId: record.deviceId,
										label: record.label,
										text: record.text,
										...(typeof record.error === "string" ? { error: record.error } : {}),
									},
								]
							}),
						}
					: {}),
			})
		}
		if (raw.type === "tool_call" && typeof raw.id === "string" && typeof raw.name === "string") {
			normalized.push({
				type: "tool_call",
				id: raw.id,
				name: raw.name,
				args: raw.args ?? {},
				...(normalizeShortcode(raw.shortcode) ? { shortcode: normalizeShortcode(raw.shortcode)! } : {}),
			})
		}
		if (raw.type === "tool_result" && typeof raw.id === "string" && typeof raw.name === "string") {
			normalized.push({
				type: "tool_result",
				id: raw.id,
				name: raw.name,
				// eslint-disable-next-line @typescript-eslint/no-base-to-string -- coerce non-string tool results to their JS string form, consistent with text parts
				result: typeof raw.result === "string" ? raw.result : String(raw.result ?? ""),
				isError: raw.isError === true ? true : undefined,
				...(normalizeShortcodeReceipt(raw.shortcode)
					? { shortcode: normalizeShortcodeReceipt(raw.shortcode)! }
					: {}),
			})
		}
		if (raw.type === "external_context" && typeof raw.source === "string") {
			normalized.push({
				type: "external_context",
				source: raw.source,
				label: typeof raw.label === "string" && raw.label.trim() ? raw.label : "External context",
				uri: typeof raw.uri === "string" ? raw.uri : undefined,
				...(typeof raw.mimeType === "string" ? { mimeType: raw.mimeType } : {}),
				...(typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes)
					? { sizeBytes: raw.sizeBytes }
					: {}),
				text: typeof raw.text === "string" ? raw.text : "",
				capturedAt: typeof raw.capturedAt === "number" && Number.isFinite(raw.capturedAt) ? raw.capturedAt : 0,
				untrusted: true,
			})
		}
		if (
			raw.type === "audio" &&
			typeof raw.assetId === "string" &&
			raw.assetId.trim() &&
			typeof raw.mimeType === "string" &&
			raw.mimeType.startsWith("audio/")
		) {
			normalized.push({
				type: "audio",
				assetId: raw.assetId,
				mimeType: raw.mimeType,
				filename: typeof raw.filename === "string" ? raw.filename : "speech.wav",
				url: isSpeechSettings(raw.speech) ? undefined : `/api/assets/${encodeURIComponent(raw.assetId)}`,
				transcript: typeof raw.transcript === "string" ? raw.transcript : undefined,
				sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : null,
				source: raw.source === "generated" || raw.source === "tool" ? raw.source : undefined,
				...(isSpeechSettings(raw.speech) ? { speech: raw.speech } : {}),
			})
		}
		if (
			(raw.type === "image" ||
				(raw.type === "video" && typeof raw.mimeType === "string" && raw.mimeType.startsWith("video/"))) &&
			typeof raw.assetId === "string"
		) {
			normalized.push({
				type: raw.type,
				assetId: raw.assetId,
				mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "application/octet-stream",
				filename: typeof raw.filename === "string" ? raw.filename : "image",
				url: typeof raw.url === "string" ? raw.url : `/api/assets/${raw.assetId}`,
				alt: typeof raw.alt === "string" ? raw.alt : undefined,
				width: typeof raw.width === "number" ? raw.width : null,
				height: typeof raw.height === "number" ? raw.height : null,
				sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : null,
				source: isImageSource(raw.source) ? raw.source : undefined,
			})
		}
	}
	return normalized
}
function isImageSource(value: unknown): value is ImagePart["source"] {
	return value === "upload" || value === "camera" || value === "generated" || value === "tool"
}
/** Host-wide utilization. Missing hardware counters stay null. */
export interface SystemMemoryMetric {
	usedBytes: number | null
	totalBytes: number | null
	loadPercent: number | null
}
export interface SystemGpuMetric {
	id: string
	name: string
	integrated: boolean
	memoryKind: "vram" | "shared"
	memory: SystemMemoryMetric
	loadPercent: number | null
	loadSource: "device" | "visible-processes" | null
	temperatureCelsius: number | null
	/** Diagnostic reason when device load is unavailable. */
	loadError?: string | null
}
export interface SystemGpuPower {
	gpuId: string
	powerLimitWatts: number
	normalPowerLimitWatts: 275
	turboPowerLimitWatts: 350
}
export interface SystemMetrics {
	sampledAt: number
	/** An admitted subconscious inference request is in progress, including prefill. */
	subconsciousActive: boolean
	cpuLoadPercent: number | null
	/** Hottest CPU package/core and DIMM sensor respectively; null if unavailable. */
	cpuTemperatureCelsius: number | null
	ramTemperatureCelsius: number | null
	ram: SystemMemoryMetric
	gpus: SystemGpuMetric[]
	/** Present only when the host power-control service is reachable. */
	gpuPower?: SystemGpuPower | null
}
export function normalizeShortcode(value: unknown): ToolCallPart["shortcode"] {
	if (!value || typeof value !== "object") return undefined
	const raw = value as Record<string, unknown>
	if (typeof raw.name !== "string" || typeof raw.revision !== "string" || typeof raw.raw !== "string")
		return undefined
	return {
		name: raw.name,
		revision: raw.revision,
		raw: raw.raw,
		notes: Array.isArray(raw.notes) ? raw.notes.filter((v): v is string => typeof v === "string") : [],
		...(typeof raw.visible === "boolean" ? { visible: raw.visible } : {}),
		...(raw.continue_on_result === true ? { continue_on_result: true } : {}),
	}
}
export function normalizeShortcodeReceipt(value: unknown): ShortcodeReceipt | undefined {
	if (!value || typeof value !== "object") return undefined
	const raw = value as Record<string, unknown>
	if (
		typeof raw.name !== "string" ||
		typeof raw.callId !== "string" ||
		!["pending", "completed", "failed", "unknown", "cancelled"].includes(String(raw.status))
	)
		return undefined
	return {
		name: raw.name,
		callId: raw.callId,
		status: raw.status as ShortcodeReceipt["status"],
		...(typeof raw.jobId === "string" ? { jobId: raw.jobId } : {}),
	}
}
export interface CalendarSyncStatus {
	running: boolean
	lastAttemptAt: number | null
	lastSuccessAt: number | null
	errors: string[]
	calendars: { uid: string; name: string }[]
}

export type RunMode = "fast" | "balanced" | "deep"

export function normalizeRunMode(value: unknown): RunMode {
	return value === "fast" || value === "deep" ? value : "balanced"
}

export type MessageRole = "user" | "assistant"
export type ReactionType = "heart" | "thumbs_up" | "thumbs_down"

export interface TextPart {
	type: "text"
	text: string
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

export interface ToolCallPart {
	type: "tool_call"
	/** Provider tool-call id; pairs with the matching ToolResultPart. */
	id: string
	name: string
	args: unknown
}

export interface ToolResultPart {
	type: "tool_result"
	/** Matches the id of the ToolCallPart this result answers. */
	id: string
	name: string
	result: string
	isError?: boolean
}

export type MessagePart = TextPart | ImagePart | ToolCallPart | ToolResultPart

// version 1: text/image only. version 2: may also carry tool_call/tool_result parts.
export interface MessageContent {
	version: 1 | 2
	parts: MessagePart[]
}

export interface ChatMessage {
	role: MessageRole
	content: MessageContent
	id?: number
}

export type LocalChatMessage = ChatMessage & { clientKey?: string }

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
}

export interface ClaraStatus {
	text: string
	updatedAt: number
}

export interface SessionRow {
	id: string
	name: string
	created_at: number
	updated_at: number
	agent_id: string | null
	archived_at?: number | null
	latest_message?: string | null
}

export type Session = SessionRow

export interface Message {
	id: number
	session_id: string
	role: MessageRole
	content: MessageContent
	created_at: number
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
	authenticated: boolean
	activeUserId: string | null
	users: UserProfile[]
}

export interface Identity {
	soul: string
	user: string
}

export type IdentityTarget = "soul" | "user"

export interface IdentityVersion {
	version: number
	content: string
	updatedAt: number
}

/** Structured wall-clock date for a calendar event. Month is 1-based. */
export interface EventDateParts {
	year: number
	month: number
	day: number
	hour?: number
	minute?: number
	second?: number
}

export interface CalendarEvent {
	id: number
	title: string
	description: string
	allDay: boolean
	at: EventDateParts
	duration: string
	metadata: Record<string, unknown>
	recurrence: Record<string, unknown> | null
}

export interface CalendarEventInput {
	title: string
	description?: string
	allDay?: boolean
	at: EventDateParts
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
}

export interface TodoItemInput {
	title: string
	description?: string
	done?: boolean
	priority?: TodoPriority
	tags?: string[]
	dependencyIds?: number[]
	dueAt?: EventDateParts | null
	metadata?: Record<string, unknown>
	sortOrder?: number | null
}

export interface AutonomyMomentSettings {
	enabled: boolean
	intervalMs: number
	minIdleMs: number
}

export type AutonomySettings = Record<"generic" | "user", AutonomyMomentSettings>

export interface MCPServerConfig {
	name: string
	transport?: "stdio" | "http" | "http-adapter"
	command?: string
	args?: string[]
	env?: Record<string, string>
	url?: string
	headers?: Record<string, string>
}

export type ToolPermissionProfileId = "chat" | "tasks" | "autonomy"
export type ToolPermissionValue = "allow" | "deny"

export interface ToolPermissionProfileOption {
	id: ToolPermissionProfileId
	label: string
	description: string
}

export interface ToolPermissionProfileSettings {
	default: ToolPermissionValue
	tools: Record<string, ToolPermissionValue>
}

export interface ToolPermissionsSettings {
	profiles: Partial<Record<ToolPermissionProfileId, ToolPermissionProfileSettings>>
}

export interface ToolIntentGuardSettings {
	enabled: boolean
	preTurnPhrases: string[]
	postTurnPhrases: string[]
}

export interface ToolCatalogItem {
	name: string
	description: string
	category: string
	source: "builtin" | "mcp"
	serverName?: string
}

export interface ToolCatalogResponse {
	profiles: ToolPermissionProfileOption[]
	tools: ToolCatalogItem[]
	mcp?: {
		ok: boolean
		error?: string
	}
}

export const DEFAULT_URL_SUMMARIZER_BASE_URL = "http://127.0.0.1:8890"
export const DEFAULT_BROWSER_SEARCH_BASE_URL = "http://127.0.0.1:8891"

export interface DeviceSettings {
	llmBaseUrl: string
	llmApiKey: string
	defaultModel: string
	urlSummarizerBaseUrl?: string
	browserSearchBaseUrl?: string
	activityHeartbeatMs?: number
	mcpServers: MCPServerConfig[]
	toolPermissions?: ToolPermissionsSettings
	toolIntentGuard?: ToolIntentGuardSettings
	autonomy?: AutonomySettings
	postRunHook?: { taskId: string }
	/** Daily soul update job. Absent = enabled; only an explicit `enabled: false` disables it. */
	soulUpdate?: { enabled?: boolean }
	memoryStore?: {
		mem0?: {
			userId?: string
			collectionName?: string
			vectorStoreProvider?: string
			vectorStoreConfig?: Record<string, unknown>
			embedderProvider?: string
			embeddingModel?: string
			embeddingBaseUrl?: string
			embeddingApiKey?: string
			embeddingDims?: number
			llmProvider?: string
			llmModel?: string
			llmBaseUrl?: string
			llmApiKey?: string
			disableHistory?: boolean
			infer?: boolean
			duplicateThreshold?: number
		}
	}
}

export interface UserPreferences {
	contextSize: number
	workspace: string
	memoryContext?: {
		enabled?: boolean
		limit?: number
		minScore?: number
		maxChars?: number
		timeoutMs?: number
	}
}

export interface Settings extends DeviceSettings, UserPreferences {}

export type StepOutputType = "text" | "json"
export type StepType = "prompt" | "magi" | "shell" | "tool" | "orchestrator"
export type StepResumePolicy = "auto" | "idempotent" | "non_resumable"

export type StepConfig =
	| { prompt: string; outputType?: StepOutputType }
	| { command: string; cwd?: string; outputType?: StepOutputType }
	| { tool: string; args?: Record<string, unknown>; outputType?: StepOutputType }

export interface TaskSchedulePolicy {
	staleAfterSeconds?: number
	runWhen?: "idle" | "immediate"
	priority?: number
}

export interface TaskStepBase {
	id: string
	label?: string
	dependsOn?: string[]
	timeout?: number
	resumePolicy?: StepResumePolicy
	idempotencyKey?: string
}

export interface TaskInlineStep extends TaskStepBase {
	type: "prompt" | "magi" | "shell" | "tool"
	config: StepConfig
}

export interface TaskConditionStep extends TaskStepBase {
	type: "condition"
	question: string
	yes: TaskStep[]
	no: TaskStep[]
}

export interface TaskLoopStep extends TaskStepBase {
	type: "loop"
	stepId?: string
	itemsFrom?: string
	parseAs: "lines" | "json-array"
	concurrency?: number
	body: TaskStep[]
}

export interface TaskUntilStep extends TaskStepBase {
	type: "until"
	condition?: string
	stopStepId?: string
	stopPath?: string
	stopEquals?: string | number | boolean | null
	maxIterations: number
	body: TaskStep[]
}

export type TaskStep = TaskInlineStep | TaskConditionStep | TaskLoopStep | TaskUntilStep | TaskOrchestratorStep

export interface TaskOrchestratorStep extends TaskStepBase {
	type: "orchestrator"
	file: string
}

export interface TaskDefinition {
	id: string
	name: string
	description?: string
	tags?: string[]
	enabled: boolean
	schedule: string | null
	cwd?: string
	statePath?: string
	schedulePolicy?: TaskSchedulePolicy
	steps: TaskStep[]
	/** Server-internal absolute path to the task folder; stripped before serialization. */
	taskDir?: string
	/**
	 * How the task is stored: a single markdown file or a multi-file folder
	 * (orchestrator). Derived from `taskDir` at serialization time; the frontend
	 * branches on this instead of the (now-stripped) `taskDir`.
	 */
	format?: "markdown" | "folder"
	invalid?: false
}

/** One editable file inside a folder-based task. */
export interface TaskFileInfo {
	/** Basename, e.g. "extract.md". */
	name: string
	/** Editor language hint, e.g. "shell" | "markdown" | "python" | "javascript" | "json" | "plaintext". */
	language: string
	/** task.js / task.json — cannot be renamed or deleted. */
	protected: boolean
	/** Whether the effective copy currently lives in the user override or core folder. */
	source: "user" | "core"
	size: number
}

/** Contents of a single folder-task file. */
export interface TaskFileContent {
	name: string
	content: string
	language: string
	source: "user" | "core"
}

/**
 * Partial update to a folder task's task.json metadata. Only provided fields are
 * changed; a `null` value deletes the key (unknown keys are preserved).
 */
export interface TaskMetaPatch {
	name?: string
	description?: string | null
	tags?: string[] | null
	enabled?: boolean
	schedule?: string | null
	cwd?: string | null
	statePath?: string | null
	timeout?: number | null
	schedulePolicy?: TaskSchedulePolicy | null
}

export type InvalidTaskDefinition = Omit<TaskDefinition, "invalid"> & {
	invalid: true
	error: string
	source: "core" | "user"
}

export type TaskDefinitionEntry = TaskDefinition | InvalidTaskDefinition

export type TaskPayload = TaskDefinitionEntry & { markdown: string }

export interface DefinitionLintResult {
	ok: boolean
	errors: string[]
	warnings: string[]
}

interface ExecutionEventScope {
	loopPath?: string
}

export type ExecutionEvent =
	| ({ type: "node:start"; id: string; label: string; summary?: string } & ExecutionEventScope)
	| ({ type: "node:waiting"; id: string; label: string; reason: string } & ExecutionEventScope)
	| ({ type: "node:token"; id: string; text: string } & ExecutionEventScope)
	| ({ type: "node:complete"; id: string; label: string; output: string } & ExecutionEventScope)
	| ({ type: "node:skip"; id: string; label: string } & ExecutionEventScope)
	| ({ type: "node:warn"; id: string; label: string; warning: string } & ExecutionEventScope)
	| ({ type: "node:error"; id: string; label: string; error: string } & ExecutionEventScope)
	| ({ type: "magi:output"; id: string; label: string; output: string } & ExecutionEventScope)
	| { type: "done" }
	| { type: "cancelled" }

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
	| (ExecutionStepBase & { type: "prompt"; config: PromptStepConfig })
	| (ExecutionStepBase & {
			type: "condition"
			config: ConditionStepConfig
			yes: ExecutionStep[]
			no: ExecutionStep[]
	  })
	| (ExecutionStepBase & { type: "loop"; config: LoopStepConfig; body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "until"; config: UntilStepConfig; body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "magi"; config: PromptStepConfig })
	| (ExecutionStepBase & { type: "shell"; config: ShellStepConfig })
	| (ExecutionStepBase & { type: "tool"; config: ToolStepConfig })
	| (ExecutionStepBase & { type: "orchestrator"; config: OrchestratorStepConfig })

export interface ExecutionTarget {
	id: string
	name: string
	cwd?: string
	statePath?: string
	taskDir?: string
	steps: ExecutionStep[]
}

export type TaskRunStatus = "idle" | "running" | "done" | "error" | "cancelled"

export type TaskLiveStreamEvent =
	| ExecutionEvent
	| { type: "error"; error: string }
	| { type: "live-stream:truncated"; dropped: number }

export interface TaskRunViewState {
	status: TaskRunStatus
	error: string
	log: string[]
	liveOutput: string
}

export interface TaskRunViewEffect {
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

export type ChatStreamEvent =
	| { type: "text"; text: string }
	| { type: "context"; usage: ChatContextUsage }
	| { type: "compact"; payload: string }
	| { type: "error"; error: string }
	// A queued steer message was delivered to the running turn. The run's assistant
	// message was split: `assistantMessageId` is the fresh row that subsequent text
	// events stream into, and `deliveredIds` are the persisted user message ids that
	// triggered the split.
	| { type: "steer"; deliveredIds: number[]; assistantMessageId: number }

export interface SchedulerSnapshot {
	now: number
	scheduler: {
		started: boolean
		starting: boolean
		lastStartError: string | null
		syncing: boolean
		pumping: boolean
		pumpingStartedAt: number | null
		runningTaskIds: string[]
		activeTaskRuns: unknown[]
		looseSchedulerTimer: boolean
	}
	agent: {
		busy: boolean
		active: unknown[]
		recentChat: {
			latestMessageAt: number | null
			busyUntil: number | null
			remainingMs: number
		}
	}
	summary: {
		tasks: number
		enabledTasks: number
		queuedWork: number
		runningWork: number
		activeWork: number
		disabledTasks: number
	}
	tasks: ScheduledTaskSnapshot[]
	queue: WorkItemSnapshot[]
}

export interface ScheduledTaskSnapshot {
	id: string
	taskId: string
	runAsUserId: string
	trigger: Record<string, unknown>
	policy: Record<string, unknown>
	enabled: boolean
	createdAt: number
	updatedAt: number
	state?: Record<string, unknown> | null
	nextEligibleInMs?: number | null
}

export interface WorkItemSnapshot {
	id: string
	scheduleId: string
	taskId: string
	runAsUserId: string
	title: string | null
	inputs: Record<string, string>
	dedupeKey: string | null
	priority: number
	runMode: RunMode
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
	kind: "chat" | "task"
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
	run: RunListItem
	inputs?: Record<string, string>
	taskHash?: string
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
		postRunHook?: { taskId?: string | null } | null
		memoryContext?: {
			enabled?: boolean
			limit?: number
			minScore?: number
			maxChars?: number
			timeoutMs?: number
		} | null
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
	recommendedModels?: {
		fast?: { text?: string | null }
		balanced?: { text?: string | null; vision?: string | null }
		deep?: { text?: string | null }
	}
	tasks?: {
		ok?: boolean
		count?: number
		invalid?: number
		error?: string
		errors?: { id: string; error: string }[]
	}
	scheduler?: {
		ok?: boolean
		started?: boolean
		starting?: boolean
		lastStartError?: string | null
		runningCount?: number
	}
	memory?: {
		context?: {
			enabled?: boolean
			limit?: number
			minScore?: number
			maxChars?: number
			timeoutMs?: number
		}
		chatEmbeddings?: {
			coverage?: number
			embeddings?: number
			messages?: number
			pendingReviewMessages?: number
		}
		reviewTask?: { id?: string; enabled?: boolean; schedule?: string | null } | null
	}
	mcp?: {
		ok?: boolean
		configured?: number
		connected?: { name: string; tools: number }[]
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

export interface ChatEmbeddingIndexResult {
	ok: true
	indexed?: number
	skipped?: number
	[key: string]: unknown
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
}

export type WorkspaceFileAction =
	| { action: "mkdir"; path: string }
	| { action: "file"; path: string; content?: string }
	| { action: "rename"; path: string; nextPath: string }
	| { action: "delete"; path: string }

export interface MemoryRecord {
	id: string
	content: string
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
		uptime?: { seconds: number; days: number; hours: number }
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
	content: string
	tags?: string[]
	metadata?: Record<string, unknown>
}

export interface MemoryUpdateInput {
	content?: string
	tags?: string[]
	metadata?: Record<string, unknown>
}

export function textContent(text: string): MessageContent {
	return { version: 1, parts: text ? [{ type: "text", text }] : [] }
}

export function normalizeContent(value: unknown): MessageContent {
	if (typeof value === "string") return parseStoredContent(value)
	if (value && typeof value === "object" && Array.isArray((value as { parts?: unknown }).parts)) {
		const parts = normalizeParts((value as { parts: unknown[] }).parts)
		const hasToolParts = parts.some((p) => p.type === "tool_call" || p.type === "tool_result")
		return { version: hasToolParts ? 2 : 1, parts }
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

export function displayText(content: MessageContent): string {
	const parts = content.parts
		// Tool parts render from the text-part traces in the UI; skip here to avoid double display.
		.filter((part) => part.type !== "tool_call" && part.type !== "tool_result")
		.map((part) => {
			if (part.type === "text") return part.text
			// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- `||` intentionally falls through on an empty-string alt/filename to the next label source; `??` would keep "" and firstNonEmpty would trim the verbatim display label, both changing rendered output
			const label = part.alt || part.filename || "image"
			return `[Image: ${label}]`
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
			})
		}
		if (raw.type === "tool_call" && typeof raw.id === "string" && typeof raw.name === "string") {
			normalized.push({ type: "tool_call", id: raw.id, name: raw.name, args: raw.args ?? {} })
		}
		if (raw.type === "tool_result" && typeof raw.id === "string" && typeof raw.name === "string") {
			normalized.push({
				type: "tool_result",
				id: raw.id,
				name: raw.name,
				// eslint-disable-next-line @typescript-eslint/no-base-to-string -- coerce non-string tool results to their JS string form, consistent with text parts
				result: typeof raw.result === "string" ? raw.result : String(raw.result ?? ""),
				isError: raw.isError === true ? true : undefined,
			})
		}
		if (raw.type === "image" && typeof raw.assetId === "string") {
			normalized.push({
				type: "image",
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

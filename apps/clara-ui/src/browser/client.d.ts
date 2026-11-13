import type { MediaGenerationCatalog, MediaGenerationRequest, MediaGenerationJob } from "./media-generation.js"
import type {
	PlaybookInputs,
	AgentConfig,
	AutomationRule,
	AutomationRuleInput,
	AutomationRun,
	Asset,
	MediaLibraryOptions,
	MediaLibraryDetails,
	MediaLibraryPage,
	MediaUpdate,
	AuthStatus,
	CalendarEntry,
	CalendarAnchor,
	EventDateParts,
	DefinitionLintResult,
	DiagnosticsResponse,
	SystemMetrics,
	SystemGpuPower,
	CalendarEvent,
	CalendarEventInput,
	ChatAttachmentPart,
	ChatHistoryReplacement,
	HealthResponse,
	Identity,
	IdentityTarget,
	IdentityVersion,
	LocalChatMessage,
	SongyaRecord,
	SongyaSummary,
	MemoryRecallPreview,
	SongyaMemoryStats,
	Message,
	MessageContent,
	MobileDevice,
	MobileAccessStatus,
	RunListItem,
	RunDetail,
	ReactionType,
	SessionRow,
	Settings,
	ModelTemplateInventory,
	ModelTemplateDocument,
	SkillInput,
	SkillRecord,
	PlaybookDefinitionEntry,
	PlaybookFileContent,
	PlaybookFileInfo,
	PlaybookMetaPatch,
	TodoItem,
	TodoItemInput,
	ToolCatalogResponse,
	UserProfile,
	UserProfileDetails,
	WorkspaceFileAction,
	WorkspaceFileContent,
	WorkspaceFileEntry,
	WorkspaceFileList,
	VoiceListenerStatus,
} from "./types.js"
import type { SoundCatalog, SoundPreview } from "./sounds.js"
import { readChatStream } from "./streams.js"
export interface ClaraClientOptions {
	baseUrl?: string
	fetcher?: typeof fetch
}
export type ChatRunPhase = "preparing" | "responding"
export interface QueuedChatMessage {
	id: number
	requestId: string
	sessionId: string
	content: MessageContent
	status: "queued" | "running" | "done" | "failed"
	messageId: number | null
	runId: string | null
	phase: ChatRunPhase | null
	error: string | null
	createdAt: number
}
export interface ChatRunRequest {
	newThoughtMessageId?: number
	messages: LocalChatMessage[]
	sessionId: string
	temperature?: number
	maxTokens?: number
	agentId?: string | null
	skillId?: string
}
export interface ChatRunStream {
	requiresEndEvent?: boolean
	body: ReadableStream<Uint8Array>
	runId: string | null
	assistantMessageId: number | null
	originalAssistantMessageId: number | null
}
export interface BootstrapState {
	settings: Settings
	health: HealthResponse
	agents: AgentConfig[]
	users: UserProfile[]
	activeUserId: string
	sessions: SessionRow[]
}
export declare const EXPECTED_USER_HEADER = "X-Clara-Expected-User"
export declare class ClaraApiError extends Error {
	readonly status: number
	readonly body: string
	constructor(message: string, status: number, body: string)
}
export declare function createClaraClient(options?: ClaraClientOptions): {
	baseUrl: string
	bootstrap(): Promise<BootstrapState>
	settings: {
		modelTemplates: (model?: string) => Promise<ModelTemplateInventory>
		saveModelTemplate: (body: {
			model: string
			template: string
			enabled: boolean
			revision: string
		}) => Promise<ModelTemplateDocument>
		previewModelTemplate: (body: { model: string; template: string; request: object }) => Promise<{
			prompt: string
			count: number
		}>
		get: () => Promise<Settings>
		normalizeDevice: (settings: Partial<Settings>) => Promise<Settings>
		compactionModels: () => Promise<{
			models: {
				id: string
				name: string
			}[]
		}>
		saveDevice: (settings: Partial<Settings>) => Promise<{
			ok: true
		}>
		saveUserPreferences: (settings: Partial<Settings>) => Promise<{
			ok: true
		}>
	}
	audio: {
		sounds: () => Promise<SoundCatalog>
		validateSounds: (
			sequence: string,
			catalog: SoundCatalog,
			signal?: AbortSignal,
		) => Promise<import("./sounds.js").SoundStep[]>
		confirmSounds: (catalog: SoundCatalog) => Promise<{ matched: boolean; catalog: SoundCatalog }>
		saveSounds: (catalog: SoundCatalog) => Promise<SoundCatalog>
		previewSounds: (sequence: string, catalog?: SoundCatalog, signal?: AbortSignal) => Promise<SoundPreview>
		playSounds: (
			sequence: string,
			catalog?: SoundCatalog,
			options?: {
				duration?: string
				playbackId?: string
				signal?: AbortSignal
			},
		) => Promise<{
			ok: true
			looping?: boolean
			name?: string
			durationSeconds?: number
			playbackId?: string | null
		}>
		stopSounds: (playbackId?: string) => Promise<{
			ok: true
		}>
		breathing: (signal?: AbortSignal) => Promise<{
			status: {
				playing: boolean
				pausedForSpeech?: boolean
				error?: string | null
				defaultError?: string | null
				loop?: string | null
				playbackId?: string | null
			}
		}>
		focusVoice: (
			clientId: string,
			sessionId: string | null,
			sequence: number,
			claim?: boolean,
			paused?: boolean,
		) => Promise<{
			accepted: boolean
		}>
		voiceStatus: (sessionId?: string, clientId?: string) => Promise<VoiceListenerStatus>
		stopVoice: () => Promise<{
			ok: true
		}>
		inputs: () => Promise<{
			inputs: {
				id: string
				label: string
				isDefault: boolean
				available: boolean
				muted: boolean
			}[]
			transcriptionInstances: number
		}>
		testMicrophone: (device: string) => Promise<{
			ok: boolean
			assetId: string
			peak: number
			transcript?: string
			error?: string
		}>
		stopRecording: () => Promise<{
			ok: true
		}>
		outputs: () => Promise<{
			outputs: {
				id: string
				label: string
				isDefault: boolean
				available: boolean
			}[]
			warning?: string
		}>
		play: (
			assetId: string,
			sessionId?: string,
		) => Promise<{
			ok: true
		}>
		stop: () => Promise<{
			ok: true
		}>
		test: (devices: string[]) => Promise<{
			ok: true
		}>
	}
	auth: {
		status: () => Promise<AuthStatus>
		login: (
			userId: string,
			pin: string,
		) => Promise<{
			ok: true
			userId: string
		}>
		logout: () => Promise<{
			ok: true
		}>
	}
	users: {
		list: () => Promise<{
			users: UserProfile[]
			activeUserId: string
		}>
		setActive: (
			userId: string,
			pin: string,
		) => Promise<{
			ok: true
			userId: string
		}>
		me: () => Promise<UserProfileDetails>
		updateMe: (input: { label: string; pin?: string; expectedUserId?: string }) => Promise<UserProfileDetails>
	}
	events: {
		get: (id: number) => Promise<CalendarEvent>
		list: () => Promise<{
			events: CalendarEvent[]
		}>
		create: (input: CalendarEventInput) => Promise<CalendarEvent>
		update: (id: number, patch: Partial<CalendarEventInput>) => Promise<CalendarEvent>
		remove: (id: number) => Promise<{
			ok: true
		}>
	}
	calendar: {
		normalize: (input: CalendarEventInput, signal?: AbortSignal) => Promise<Omit<CalendarEvent, "id">>
		syncStatus: () => Promise<import("./types.js").CalendarSyncStatus>
		sync: () => Promise<import("./types.js").CalendarSyncStatus>
		preview: (
			input: {
				at: CalendarAnchor | string
				endAt?: CalendarAnchor | string
				duration?: string | null
				allDay?: boolean
			},
			signal?: AbortSignal,
		) => Promise<{
			at: EventDateParts
			startEpochMs: number
			endEpochMs: number
			endAt: EventDateParts
			displayEndAt: EventDateParts
			duration: string
		}>
		list: (opts?: {
			query?: string
			from?: number | string
			to?: number | string
			cursor?: string
			signal?: AbortSignal
		}) => Promise<{
			entries: CalendarEntry[]
			timeZone: string
			truncated: boolean
			nextCursor: string | null
			warnings?: string[]
		}>
	}
	todos: {
		list: (opts?: {
			done?: boolean
			query?: string
			archived?: boolean | "all"
			limit?: number
			cursor?: string
			displayQuery?: string
			related?: boolean
		}) => Promise<{
			todos: TodoItem[]
			nextCursor?: string | null
			related?: TodoItem[]
			warnings?: string[]
		}>
		create: (input: TodoItemInput) => Promise<TodoItem>
		update: (id: number, patch: Partial<TodoItemInput>) => Promise<TodoItem>
		remove: (id: number) => Promise<{
			ok: true
		}>
	}
	automations: {
		list: (opts?: { query?: string; archived?: "active" | "archived" | "all" }) => Promise<{
			automations: AutomationRule[]
			timeZone: string
		}>
		get: (id: string) => Promise<AutomationRule>
		create: (input: AutomationRuleInput) => Promise<AutomationRule>
		update: (id: string, expectedRevision: number, patch: Partial<AutomationRuleInput>) => Promise<AutomationRule>
		archive: (id: string, expectedRevision: number) => Promise<AutomationRule>
		restore: (id: string, expectedRevision: number) => Promise<AutomationRule>
		history: (
			id: string,
			limit?: number,
		) => Promise<{
			runs: AutomationRun[]
		}>
		openRuns: (opts?: { limit?: number }) => Promise<{
			runs: AutomationRun[]
		}>
		approveRun: (id: string) => Promise<AutomationRun>
		denyRun: (id: string) => Promise<AutomationRun>
		cancelRun: (id: string) => Promise<AutomationRun>
	}
	mobile: {
		status: () => Promise<MobileAccessStatus>
		qr: () => Promise<{
			payload: string
		}>
		devices: () => Promise<{
			devices: MobileDevice[]
		}>
		revokeDevice: (id: number) => Promise<{
			ok: true
			id: number
		}>
		revokeAllDevices: () => Promise<{
			revoked: number
		}>
	}
	identity: {
		get: () => Promise<Identity>
		save: (identity: import("./types.js").IdentityEdit) => Promise<{
			ok: true
			versions: Partial<Record<IdentityTarget, number>>
		}>
		versions: (target: IdentityTarget) => Promise<{
			versions: IdentityVersion[]
			nextVersion: number
		}>
		restore: (
			target: IdentityTarget,
			version: number,
			expectedVersion: number,
		) => Promise<{
			ok: true
		}>
	}
	agents: {
		list: () => Promise<AgentConfig[]>
	}
	skills: {
		list: () => Promise<SkillRecord[]>
		create: (
			input?: Partial<SkillInput> & {
				id?: string
			},
		) => Promise<SkillRecord>
		get: (id: string) => Promise<SkillRecord>
		save: (id: string, input: SkillInput) => Promise<SkillRecord>
		delete: (id: string) => Promise<{
			ok: true
			mode: "removed" | "disabled"
		}>
		reset: (id: string) => Promise<{
			ok: true
		}>
	}
	subconscious: {
		control: (signal?: AbortSignal) => Promise<{
			enabled: boolean
		}>
		setEnabled: (enabled: boolean) => Promise<{
			enabled: boolean
		}>
		sessions: (signal?: AbortSignal) => Promise<{
			sessions: import("./subconscious-inspector.js").InspectedSession[]
			warnings: string[]
		}>
		detail: (id: string, signal?: AbortSignal) => Promise<import("./subconscious-inspector.js").SubconsciousDetail>
		context: (id: string, signal?: AbortSignal) => Promise<import("./subconscious-inspector.js").InspectedContext>
		job: (
			id: string,
			jobId: string,
			signal?: AbortSignal,
		) => Promise<import("./subconscious-inspector.js").InspectedJobDetail>
		result: (
			id: string,
			resultId: string,
			signal?: AbortSignal,
		) => Promise<{
			content: string
		}>
	}
	sessions: {
		prepareRecall: (
			id: string,
			signal?: AbortSignal,
		) => Promise<{
			ok: boolean
		}>
		context: (
			id: string,
			source?: "sent" | "preview",
			temperature?: number,
			signal?: AbortSignal,
			countTokens?: boolean,
		) => Promise<{
			snapshot: import("./chat-context.js").ChatContextSnapshot | null
		}>
		countContext: (
			id: string,
			signal?: AbortSignal,
		) => Promise<{
			count: import("./chat-context.js").ChatContextCount
		}>
		list: (archived?: boolean, limit?: number) => Promise<SessionRow[]>
		create: (name?: string) => Promise<SessionRow>
		get: (id: string) => Promise<SessionRow>
		update: (
			id: string,
			patch: {
				name?: string
				agent_id?: string | null
				archived?: boolean
				listening_mode?: import("./types.js").VoiceListeningMode
				advanced_tools_enabled?: boolean
				reasoning_effort?: string | null
				chat_brain?: import("./chat-brain.js").ChatBrain
			},
		) => Promise<SessionRow>
		markPrivate: (id: string, password: string) => Promise<SessionRow>
		makePublic: (id: string) => Promise<SessionRow>
		unlock: (id: string, password: string) => Promise<SessionRow>
		lock: (id: string) => Promise<SessionRow>
		delete: (id: string) => Promise<{
			ok: true
		}>
		messages: (id: string, signal?: AbortSignal) => Promise<Message[]>
		markRead: (
			id: string,
			messages: {
				id: number
				token: string
			}[],
			signal?: AbortSignal,
		) => Promise<{
			session: SessionRow
			read: {
				id: number
				token: string
			}[]
		}>
		queueCompaction: (
			id: string,
			signal?: AbortSignal,
		) => Promise<{
			queued: boolean
		}>
		appendMessage: (
			id: string,
			role: "user" | "assistant",
			content: MessageContent | string,
		) => Promise<{
			id: number
			created_at: number
		}>
		replaceMessages: (
			id: string,
			messages: {
				id?: number
				role: string
				content: MessageContent | string
			}[],
			expectedLastMessageId?: number | null,
			signal?: AbortSignal,
		) => Promise<ChatHistoryReplacement>
		clearMessages: (id: string) => Promise<{
			ok: true
		}>
		reactions: (id: string, signal?: AbortSignal) => Promise<Record<number, ReactionType>>
	}
	messages: {
		setReaction: (
			id: number,
			type: ReactionType,
		) => Promise<{
			ok: true
		}>
		clearReaction: (id: number) => Promise<{
			ok: true
		}>
	}
	chat: {
		queue: (sessionId: string) => Promise<{
			messages: QueuedChatMessage[]
			run?: {
				id: string
				assistantMessageId: number
				phase: ChatRunPhase
			} | null
			pendingSteerIds?: number[]
			historyRevision?: string | null
		}>
		enqueue: (input: {
			requestId: string
			sessionId?: string | null
			content: MessageContent
			temperature?: number
			agentId?: string | null
			skillId?: string
		}) => Promise<{
			message: QueuedChatMessage
		}>
		retryQueued: (
			sessionId: string,
			retryId: number,
		) => Promise<{
			ok: true
		}>
		start: (input: ChatRunRequest, signal?: AbortSignal) => Promise<ChatRunStream>
		reconnect: (
			sessionId: string,
			signal?: AbortSignal,
			options?: {
				runId?: string | null
				afterEventIndex?: number
				allowRecent?: boolean
			},
		) => Promise<ChatRunStream | null>
		stop: (sessionId: string, runId?: string | null) => Promise<void>
		steer: (
			sessionId: string,
			content: MessageContent,
			signal?: AbortSignal,
			requestId?: string,
		) => Promise<{
			messageId: number
			queued?: boolean
		}>
		readStream: typeof readChatStream
		stopRun: (runId: string) => Promise<void>
	}
	playbooks: {
		list: () => Promise<PlaybookDefinitionEntry[]>
		get: (id: string) => Promise<PlaybookDefinitionEntry>
		create: (name: string) => Promise<PlaybookDefinitionEntry>
		delete: (id: string) => Promise<{
			ok: true
		}>
		validate: (id: string) => Promise<DefinitionLintResult>
		listFiles: (id: string) => Promise<PlaybookFileInfo[]>
		getFile: (id: string, name: string) => Promise<PlaybookFileContent>
		saveFile: (id: string, name: string, content: string) => Promise<PlaybookFileInfo>
		createFile: (id: string, name: string, content?: string) => Promise<PlaybookFileInfo>
		deleteFile: (
			id: string,
			name: string,
		) => Promise<{
			ok: true
		}>
		saveMeta: (id: string, patch: PlaybookMetaPatch) => Promise<PlaybookDefinitionEntry>
		startRun: (
			id: string,
			options?: {
				inputs?: PlaybookInputs
				reasoning_effort?: string | null
				signal?: AbortSignal
			},
		) => Promise<ReadableStream<Uint8Array>>
		reconnectRun: (id: string, signal?: AbortSignal) => Promise<ReadableStream<Uint8Array> | null>
		stopRun: (id: string, runId?: string) => Promise<void>
	}
	playbookQueue: {
		enqueue: (
			playbook: string,
			options?: {
				inputs?: PlaybookInputs
				title?: string
				dedupeKey?: string
				priority?: number
			},
		) => Promise<unknown>
	}
	runs: {
		list: (limit?: number) => Promise<RunListItem[]>
		get: (id: string, limit?: number) => Promise<RunDetail>
	}
	diagnostics: {
		get: () => Promise<DiagnosticsResponse>
	}
	system: {
		metrics: (signal?: AbortSignal) => Promise<SystemMetrics>
		setGpuTurbo: (turbo: boolean) => Promise<SystemGpuPower>
	}
	tools: {
		catalog: () => Promise<ToolCatalogResponse>
	}
	activity: {
		streamUrl: (since?: number) => string
		openStream: (since?: number, signal?: AbortSignal) => Promise<ReadableStream<Uint8Array>>
		test: (body?: { type?: string; count?: number; channel?: string; text?: string }) => Promise<{
			ok: true
			emitted: number
			seq: number[]
		}>
	}
	media: {
		regenerate: (id: string, requestId: string) => Promise<MediaGenerationJob>
		generationCatalog: () => Promise<MediaGenerationCatalog>
		generations: () => Promise<{
			jobs: MediaGenerationJob[]
		}>
		generate: (input: MediaGenerationRequest) => Promise<MediaGenerationJob>
		generation: (id: string) => Promise<MediaGenerationJob>
		cancelGeneration: (id: string) => Promise<MediaGenerationJob>
		showOnDisplay: (id: string) => Promise<unknown>
		details: (id: string) => Promise<MediaLibraryDetails>
		preview: (id: string) => Promise<{
			text: string
			truncated: boolean
		}>
		list: (options?: MediaLibraryOptions) => Promise<MediaLibraryPage>
		update: (id: string, metadata: MediaUpdate) => Promise<Asset>
		rename: (id: string, filename: string) => Promise<Asset>
		delete: (id: string) => Promise<{
			ok: true
		}>
	}
	assets: {
		list: (limit?: number) => Promise<Asset[]>
		get: (id: string) => Promise<Asset>
		url: (id: string) => string
		upload: (file: File, source?: "upload" | "camera" | "generated" | "tool") => Promise<Asset>
	}
	attachments: {
		upload: (file: File) => Promise<ChatAttachmentPart>
	}
	files: {
		list: (path?: string) => Promise<WorkspaceFileList>
		read: (path: string) => Promise<WorkspaceFileContent>
		write: (path: string, content: string) => Promise<WorkspaceFileEntry>
		action: (body: WorkspaceFileAction) => Promise<
			| WorkspaceFileEntry
			| {
					path: string
			  }
		>
		upload: (
			path: string,
			files: FileList | File[],
		) => Promise<{
			files: WorkspaceFileEntry[]
		}>
		rawUrl: (path: string) => string
	}
	memory: {
		songyaList: (
			query?: string,
			kind?: string,
			offset?: number,
		) => Promise<{
			items: SongyaSummary[]
			total: number
			diagnostics?: {
				path: string
				message: string
			}[]
		}>
		songyaGet: (id: string, source?: string) => Promise<SongyaRecord>
		songyaSave: (
			input: Record<string, unknown>,
			key: string,
		) => Promise<{
			status: string
			data: {
				status?: string
				refs?: Record<string, string>
			}
		}>
		preview: (text: string, role?: "user" | "assistant") => Promise<MemoryRecallPreview>
		configuration: () => Promise<import("./types.js").SongyaMemoryConfiguration>
		stats: () => Promise<SongyaMemoryStats>
	}
	health: {
		get: () => Promise<HealthResponse>
	}
}

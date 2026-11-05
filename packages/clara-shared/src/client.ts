import type { MediaGenerationCatalog, MediaGenerationRequest, MediaGenerationJob } from "./media-generation"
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
	MemoryInput,
	MemoryListOptions,
	MemoryListResult,
	MemoryRecord,
	MemoryRecallPreview,
	MemoryStats,
	SongyaMemoryStats,
	MemoryConfiguration,
	MemoryUpdateInput,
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
	PlaybookPayload,
	ToolCatalogResponse,
	UserProfile,
	UserProfileDetails,
	WorkspaceFileAction,
	WorkspaceFileContent,
	WorkspaceFileEntry,
	WorkspaceFileList,
	VoiceListenerStatus,
} from "./types.ts"
import type { SoundCatalog, SoundPreview } from "./sounds.ts"
import { CHAT_STREAM_IDLE_TIMEOUT_MS, ChatStreamInterruptedError, readChatStream } from "./streams.ts"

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
	// The assistant row created when the run started. Differs from assistantMessageId
	// once a steer has split the run's assistant message; the stream replays every
	// text event of the run, so consumers anchor on the root row and follow steer
	// events to later rows.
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

export class ClaraApiError extends Error {
	readonly status: number
	readonly body: string

	constructor(message: string, status: number, body: string) {
		super(message)
		this.name = "ClaraApiError"
		this.status = status
		this.body = body
	}
}

export function createClaraClient(options: ClaraClientOptions = {}) {
	const fetcher = options.fetcher ?? fetch
	const baseUrl = normalizeBaseUrl(options.baseUrl)

	async function request<T>(path: string, init?: RequestInit): Promise<T> {
		const response = await fetcher(apiUrl(baseUrl, path), init)
		if (!response.ok) throw await errorFromResponse(response)
		return (await response.json()) as T
	}

	async function requestEmpty(path: string, init?: RequestInit): Promise<void> {
		const response = await fetcher(apiUrl(baseUrl, path), init)
		if (!response.ok) throw await errorFromResponse(response)
	}

	async function requestChatStream(path: string, init: RequestInit): Promise<Response> {
		// Bound connection establishment only. A responding stream can run indefinitely.
		const deadline = new AbortController()
		const timer = setTimeout(() => deadline.abort(), CHAT_STREAM_IDLE_TIMEOUT_MS)
		const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal
		try {
			return await fetcher(apiUrl(baseUrl, path), { ...init, signal })
		} catch (error) {
			if (deadline.signal.aborted && !init.signal?.aborted)
				throw new ChatStreamInterruptedError("Chat connection did not respond")
			throw error
		} finally {
			clearTimeout(timer)
		}
	}

	return {
		baseUrl,

		async bootstrap(): Promise<BootstrapState> {
			const [settings, health, agents, usersState, sessions] = await Promise.all([
				request<Settings>("/api/settings"),
				request<HealthResponse>("/api/health"),
				request<AgentConfig[]>("/api/agents"),
				request<{ users: UserProfile[]; activeUserId: string }>("/api/users"),
				request<SessionRow[]>("/api/sessions"),
			])
			return {
				settings,
				health,
				agents,
				users: usersState.users,
				activeUserId: usersState.activeUserId,
				sessions,
			}
		},

		settings: {
			modelTemplates: (model?: string) =>
				request<ModelTemplateInventory>(
					`/api/settings/model-templates${model ? `?model=${encodeURIComponent(model)}` : ""}`,
				),
			saveModelTemplate: (body: { model: string; template: string; enabled: boolean; revision: string }) =>
				request<ModelTemplateDocument>("/api/settings/model-templates", jsonInit("POST", body)),
			previewModelTemplate: (body: { model: string; template: string; request: object }) =>
				request<{ prompt: string; count: number }>(
					"/api/settings/model-templates",
					jsonInit("POST", { ...body, action: "preview" }),
				),
			get: () => request<Settings>("/api/settings"),
			compactionModels: () =>
				request<{ models: { id: string; name: string }[] }>("/api/settings/compaction/models"),
			saveDevice: (settings: Partial<Settings>) =>
				request<{ ok: true }>("/api/settings/device", jsonInit("POST", settings)),
			saveUserPreferences: (settings: Partial<Settings>) =>
				request<{ ok: true }>("/api/settings/user-preferences", jsonInit("POST", settings)),
		},

		audio: {
			sounds: () => request<SoundCatalog>("/api/audio/sounds"),
			saveSounds: (catalog: SoundCatalog) => request<SoundCatalog>("/api/audio/sounds", jsonInit("PUT", catalog)),
			previewSounds: (sequence: string, catalog?: SoundCatalog, signal?: AbortSignal) =>
				request<SoundPreview>("/api/audio/sounds/preview", {
					...jsonInit("POST", { sequence, catalog }),
					signal,
				}),
			playSounds: (
				sequence: string,
				catalog?: SoundCatalog,
				options: { duration?: string; playbackId?: string; signal?: AbortSignal } = {},
			) =>
				request<{
					ok: true
					looping?: boolean
					name?: string
					durationSeconds?: number
					playbackId?: string | null
				}>(
					`/api/audio/sounds/playback${options.playbackId ? `/${encodeURIComponent(options.playbackId)}` : ""}`,
					{
						...jsonInit("POST", {
							sequence,
							catalog,
							duration: options.duration,
							playbackId: options.playbackId,
						}),
						signal: options.signal,
					},
				),
			stopSounds: (playbackId?: string) =>
				request<{ ok: true }>(
					`/api/audio/sounds/playback${playbackId ? `/${encodeURIComponent(playbackId)}` : ""}`,
					{ method: "DELETE" },
				),
			breathing: (signal?: AbortSignal) =>
				request<{
					status: {
						playing: boolean
						pausedForSpeech?: boolean
						error?: string | null
						defaultError?: string | null
						loop?: string | null
						playbackId?: string | null
					}
				}>("/api/audio/breathing", { signal }),
			focusVoice: (clientId: string, sessionId: string | null, sequence: number, claim = false, paused = false) =>
				request<{ accepted: boolean }>("/api/audio/voice/focus", {
					...jsonInit("POST", { clientId, sessionId, sequence, claim, paused }),
					keepalive: true,
				}),
			voiceStatus: (sessionId?: string, clientId?: string) => {
				const query = new URLSearchParams()
				if (sessionId) query.set("sessionId", sessionId)
				if (clientId) query.set("clientId", clientId)
				return request<VoiceListenerStatus>(`/api/audio/voice${query.size ? `?${query}` : ""}`)
			},
			stopVoice: () => request<{ ok: true }>("/api/audio/voice", { method: "DELETE" }),
			inputs: () =>
				request<{
					inputs: { id: string; label: string; isDefault: boolean; available: boolean; muted: boolean }[]
					transcriptionInstances: number
				}>("/api/audio/inputs"),
			testMicrophone: (device: string) =>
				request<{ ok: boolean; assetId: string; peak: number; transcript?: string; error?: string }>(
					"/api/audio/record",
					jsonInit("POST", { device }),
				),
			stopRecording: () => request<{ ok: true }>("/api/audio/record", { method: "DELETE" }),
			outputs: () =>
				request<{
					outputs: { id: string; label: string; isDefault: boolean; available: boolean }[]
					warning?: string
				}>("/api/audio/outputs"),
			play: (assetId: string, sessionId?: string) =>
				request<{ ok: true }>(
					"/api/audio/playback",
					jsonInit("POST", { assetId, ...(sessionId ? { sessionId } : {}) }),
				),
			stop: () => request<{ ok: true }>("/api/audio/playback", { method: "DELETE" }),
			test: (devices: string[]) =>
				request<{ ok: true }>("/api/audio/playback", jsonInit("POST", { test: true, devices })),
		},

		auth: {
			status: () => request<AuthStatus>("/api/auth/status"),
			login: (userId: string, pin: string) =>
				request<{ ok: true; userId: string }>("/api/auth/login", jsonInit("POST", { userId, pin })),
			logout: () => request<{ ok: true }>("/api/auth/logout", { method: "POST" }),
		},

		users: {
			list: () => request<{ users: UserProfile[]; activeUserId: string }>("/api/users"),
			setActive: (userId: string, pin: string) =>
				request<{ ok: true; userId: string }>("/api/users/active", jsonInit("POST", { userId, pin })),
			me: () => request<UserProfileDetails>("/api/users/me"),
			updateMe: (input: { label: string; pin?: string }) =>
				request<UserProfileDetails>("/api/users/me", jsonInit("PUT", input)),
		},

		events: {
			get: (id: number) => request<CalendarEvent>(`/api/events/${id}`),
			list: () => request<{ events: CalendarEvent[] }>("/api/events"),
			create: (input: CalendarEventInput) => request<CalendarEvent>("/api/events", jsonInit("POST", input)),
			update: (id: number, patch: Partial<CalendarEventInput>) =>
				request<CalendarEvent>(`/api/events/${id}`, jsonInit("PATCH", patch)),
			remove: (id: number) => request<{ ok: true }>(`/api/events/${id}`, { method: "DELETE" }),
		},

		calendar: {
			syncStatus: () => request<import("./types").CalendarSyncStatus>("/api/calendar/sync"),
			sync: () => request<import("./types").CalendarSyncStatus>("/api/calendar/sync", { method: "POST" }),
			preview: (
				input: {
					at: CalendarAnchor | string
					endAt?: CalendarAnchor | string
					duration?: string | null
					allDay?: boolean
				},
				signal?: AbortSignal,
			) =>
				request<{
					at: EventDateParts
					startEpochMs: number
					endEpochMs: number
					endAt: EventDateParts
					displayEndAt: EventDateParts
					duration: string
				}>("/api/calendar/preview", { ...jsonInit("POST", input), signal }),
			list: (opts?: {
				query?: string
				from?: number | string
				to?: number | string
				cursor?: string
				signal?: AbortSignal
			}) => {
				const search = new URLSearchParams()
				if (opts?.query) search.set("q", opts.query)
				if (opts?.from !== undefined) search.set("from", String(opts.from))
				if (opts?.to !== undefined) search.set("to", String(opts.to))
				if (opts?.cursor) search.set("cursor", opts.cursor)
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request<{
					entries: CalendarEntry[]
					timeZone: string
					truncated: boolean
					nextCursor: string | null
					warnings?: string[]
				}>(`/api/calendar${query}`, { signal: opts?.signal })
			},
		},

		todos: {
			list: (opts?: {
				done?: boolean
				query?: string
				archived?: boolean | "all"
				limit?: number
				cursor?: string
				displayQuery?: string
				related?: boolean
			}) => {
				const search = new URLSearchParams()
				if (opts?.done !== undefined) search.set("done", String(opts.done))
				if (opts?.query) search.set("q", opts.query)
				if (opts?.archived !== undefined) search.set("archived", String(opts.archived))
				if (opts?.limit !== undefined) search.set("limit", String(opts.limit))
				if (opts?.cursor) search.set("cursor", opts.cursor)
				if (opts?.displayQuery) search.set("display_q", opts.displayQuery)
				if (opts?.related) search.set("related", "1")
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request<{
					todos: TodoItem[]
					nextCursor?: string | null
					related?: TodoItem[]
					warnings?: string[]
				}>(`/api/todos${query}`)
			},
			create: (input: TodoItemInput) => request<TodoItem>("/api/todos", jsonInit("POST", input)),
			update: (id: number, patch: Partial<TodoItemInput>) =>
				request<TodoItem>(`/api/todos/${id}`, jsonInit("PATCH", patch)),
			remove: (id: number) => request<{ ok: true }>(`/api/todos/${id}`, { method: "DELETE" }),
		},

		automations: {
			list: (opts?: { query?: string; archived?: "active" | "archived" | "all" }) => {
				const search = new URLSearchParams()
				if (opts?.query) search.set("q", opts.query)
				if (opts?.archived) search.set("archived", opts.archived)
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request<{ automations: AutomationRule[]; timeZone: string }>(`/api/automations${query}`)
			},
			get: (id: string) => request<AutomationRule>(`/api/automations/${encodeURIComponent(id)}`),
			create: (input: AutomationRuleInput) =>
				request<AutomationRule>("/api/automations", jsonInit("POST", input)),
			update: (id: string, expectedRevision: number, patch: Partial<AutomationRuleInput>) =>
				request<AutomationRule>(
					`/api/automations/${encodeURIComponent(id)}`,
					jsonInit("PATCH", { ...patch, expected_revision: expectedRevision }),
				),
			archive: (id: string, expectedRevision: number) =>
				request<AutomationRule>(
					`/api/automations/${encodeURIComponent(id)}?expected_revision=${expectedRevision}`,
					{ method: "DELETE" },
				),
			restore: (id: string, expectedRevision: number) =>
				request<AutomationRule>(
					`/api/automations/${encodeURIComponent(id)}/restore`,
					jsonInit("POST", { expected_revision: expectedRevision }),
				),
			history: (id: string, limit = 50) =>
				request<{ runs: AutomationRun[] }>(
					`/api/automations/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`,
				),
			openRuns: (opts?: { limit?: number }) => {
				const search = new URLSearchParams()
				if (opts?.limit !== undefined) search.set("limit", String(opts.limit))
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request<{ runs: AutomationRun[] }>(`/api/automations/runs${query}`)
			},
			approveRun: (id: string) =>
				request<AutomationRun>(`/api/automations/runs/${encodeURIComponent(id)}/approve`, jsonInit("POST", {})),
			denyRun: (id: string) =>
				request<AutomationRun>(`/api/automations/runs/${encodeURIComponent(id)}/deny`, jsonInit("POST", {})),
			cancelRun: (id: string) =>
				request<AutomationRun>(`/api/automations/runs/${encodeURIComponent(id)}/cancel`, jsonInit("POST", {})),
		},

		mobile: {
			status: () => request<MobileAccessStatus>("/api/mobile/status"),
			qr: () => request<{ payload: string }>("/api/mobile/qr"),
			devices: () => request<{ devices: MobileDevice[] }>("/api/mobile/devices"),
			revokeDevice: (id: number) =>
				request<{ ok: true; id: number }>(`/api/mobile/devices/${id}/revoke`, jsonInit("POST", {})),
			revokeAllDevices: () => request<{ revoked: number }>("/api/mobile/devices", jsonInit("POST", {})),
		},

		identity: {
			get: () => request<Identity>("/api/identity"),
			save: (identity: import("./types").IdentityEdit) =>
				request<{ ok: true; versions: Partial<Record<IdentityTarget, number>> }>(
					"/api/identity",
					jsonInit("PUT", identity),
				),
			versions: (target: IdentityTarget) =>
				request<{ versions: IdentityVersion[]; nextVersion: number }>(
					`/api/identity/versions?target=${target}`,
				),
			restore: (target: IdentityTarget, version: number, expectedVersion: number) =>
				request<{ ok: true }>("/api/identity/restore", jsonInit("POST", { target, version, expectedVersion })),
		},

		agents: {
			list: () => request<AgentConfig[]>("/api/agents"),
		},

		skills: {
			list: () => request<SkillRecord[]>("/api/skills"),
			create: (input: Partial<SkillInput> & { id?: string } = {}) =>
				request<SkillRecord>("/api/skills", jsonInit("POST", input)),
			get: (id: string) => request<SkillRecord>(`/api/skills/${encodeURIComponent(id)}`),
			save: (id: string, input: SkillInput) =>
				request<SkillRecord>(`/api/skills/${encodeURIComponent(id)}`, jsonInit("PUT", input)),
			delete: (id: string) =>
				request<{ ok: true; mode: "removed" | "disabled" }>(`/api/skills/${encodeURIComponent(id)}`, {
					method: "DELETE",
				}),
			reset: (id: string) =>
				request<{ ok: true }>(`/api/skills/${encodeURIComponent(id)}?reset=1`, { method: "DELETE" }),
		},

		subconscious: {
			control: (signal?: AbortSignal) => request<{ enabled: boolean }>("/api/subconscious/control", { signal }),
			setEnabled: (enabled: boolean) =>
				request<{ enabled: boolean }>("/api/subconscious/control", jsonInit("POST", { enabled })),
			sessions: (signal?: AbortSignal) =>
				request<{ sessions: import("./subconscious-inspector").InspectedSession[]; warnings: string[] }>(
					"/api/subconscious/sessions",
					{ signal },
				),
			detail: (id: string, signal?: AbortSignal) =>
				request<import("./subconscious-inspector").SubconsciousDetail>(
					`/api/subconscious/sessions/${encodeURIComponent(id)}`,
					{ signal },
				),
			context: (id: string, signal?: AbortSignal) =>
				request<import("./subconscious-inspector").InspectedContext>(
					`/api/subconscious/sessions/${encodeURIComponent(id)}/context`,
					{ signal },
				),
			job: (id: string, jobId: string, signal?: AbortSignal) =>
				request<import("./subconscious-inspector").InspectedJobDetail>(
					`/api/subconscious/sessions/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}`,
					{ signal },
				),
			result: (id: string, resultId: string, signal?: AbortSignal) =>
				request<{ content: string }>(
					`/api/subconscious/sessions/${encodeURIComponent(id)}/results/${encodeURIComponent(resultId)}`,
					{ signal },
				),
		},

		sessions: {
			prepareRecall: (id: string, signal?: AbortSignal) =>
				request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/context`, {
					...jsonInit("POST", {}),
					signal,
				}),
			context: (id: string, source: "sent" | "preview" = "sent", temperature?: number, signal?: AbortSignal) =>
				request<{ snapshot: import("./chat-context").ChatContextSnapshot | null }>(
					`/api/sessions/${encodeURIComponent(id)}/context?source=${source}${temperature === undefined ? "" : `&temperature=${temperature}`}`,
					{ signal },
				),
			list: (archived = false) => request<SessionRow[]>(`/api/sessions${archived ? "?archived=1" : ""}`),
			create: (name?: string) => request<SessionRow>("/api/sessions", jsonInit("POST", { name })),
			get: (id: string) => request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}`),
			update: (
				id: string,
				patch: {
					name?: string
					agent_id?: string | null
					archived?: boolean
					listening_mode?: import("./types").VoiceListeningMode
					advanced_tools_enabled?: boolean
					reasoning_effort?: string | null
					chat_brain?: import("./chat-brain").ChatBrain
				},
			) => request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}`, jsonInit("PUT", patch)),
			markPrivate: (id: string, password: string) =>
				request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}/privacy`, jsonInit("POST", { password })),
			makePublic: (id: string) =>
				request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}/privacy`, { method: "DELETE" }),
			unlock: (id: string, password: string) =>
				request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}/unlock`, jsonInit("POST", { password })),
			lock: (id: string) =>
				request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}/unlock`, { method: "DELETE" }),
			delete: (id: string) =>
				request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
			messages: (id: string, signal?: AbortSignal) =>
				request<Message[]>(`/api/sessions/${encodeURIComponent(id)}/messages`, signal ? { signal } : undefined),
			markRead: (id: string, messages: { id: number; token: string }[], signal?: AbortSignal) =>
				request<{ session: SessionRow; read: { id: number; token: string }[] }>(
					`/api/sessions/${encodeURIComponent(id)}/read`,
					jsonInit("POST", { messages }, signal),
				),

			queueCompaction: (id: string, signal?: AbortSignal) =>
				request<{ queued: boolean }>(`/api/sessions/${encodeURIComponent(id)}/compaction`, {
					...jsonInit("POST", {}),
					signal,
				}),
			appendMessage: (id: string, role: "user" | "assistant", content: MessageContent | string) =>
				request<{ id: number; created_at: number }>(
					`/api/sessions/${encodeURIComponent(id)}/messages`,
					jsonInit("POST", { role, content }),
				),
			replaceMessages: (
				id: string,
				messages: { id?: number; role: string; content: MessageContent | string }[],
				expectedLastMessageId?: number | null,
				signal?: AbortSignal,
			) =>
				request<ChatHistoryReplacement>(`/api/sessions/${encodeURIComponent(id)}/messages`, {
					...jsonInit("PUT", { messages, expectedLastMessageId }),
					...(signal ? { signal } : {}),
				}),
			clearMessages: (id: string) =>
				request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/messages`, { method: "DELETE" }),
			reactions: (id: string, signal?: AbortSignal) =>
				request<Record<number, ReactionType>>(
					`/api/sessions/${encodeURIComponent(id)}/reactions`,
					signal ? { signal } : undefined,
				),
		},

		messages: {
			setReaction: (id: number, type: ReactionType) =>
				request<{ ok: true }>(`/api/messages/${id}/reaction`, jsonInit("PUT", { type })),
			clearReaction: (id: number) => request<{ ok: true }>(`/api/messages/${id}/reaction`, { method: "DELETE" }),
		},

		chat: {
			queue: (sessionId: string) =>
				request<{
					messages: QueuedChatMessage[]
					run?: { id: string; assistantMessageId: number; phase: ChatRunPhase } | null
					pendingSteerIds?: number[]
					historyRevision?: string | null
				}>(`/api/chat/queue?sessionId=${encodeURIComponent(sessionId)}`),
			enqueue: (input: {
				requestId: string
				sessionId?: string | null
				content: MessageContent
				temperature?: number
				agentId?: string | null
				skillId?: string
			}) => request<{ message: QueuedChatMessage }>("/api/chat/queue", jsonInit("POST", input)),
			retryQueued: (sessionId: string, retryId: number) =>
				request<{ ok: true }>("/api/chat/queue", jsonInit("POST", { sessionId, retryId })),
			start: async (input: ChatRunRequest, signal?: AbortSignal): Promise<ChatRunStream> => {
				const response = await requestChatStream("/api/chat", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						messages: input.messages,
						sessionId: input.sessionId,
						temperature: input.temperature,
						maxTokens: input.maxTokens,

						...(input.newThoughtMessageId !== undefined
							? { newThoughtMessageId: input.newThoughtMessageId }
							: {}),
						...(input.agentId ? { agentId: input.agentId } : {}),
						...(input.skillId ? { skillId: input.skillId } : {}),
					}),
					signal,
				})
				return await expectStream(response)
			},
			reconnect: async (
				sessionId: string,
				signal?: AbortSignal,
				options: { runId?: string | null; afterEventIndex?: number; allowRecent?: boolean } = {},
			): Promise<ChatRunStream | null> => {
				const query = new URLSearchParams()
				query.set(options.runId ? "runId" : "sessionId", options.runId ?? sessionId)
				if (options.afterEventIndex !== undefined) query.set("afterEventIndex", String(options.afterEventIndex))
				if (options.allowRecent) query.set("includeRecent", "1")
				const response = await requestChatStream(`/api/chat?${query}`, {
					signal,
				})
				if (response.status === 204) return null
				if (!response.ok) throw await errorFromResponse(response)
				if (!response.body) throw new ClaraApiError("Empty response", response.status, "")
				return readStreamHeaders(response)
			},
			stop: async (sessionId: string, runId: string | null = null) => {
				const query = runId
					? `runId=${encodeURIComponent(runId)}`
					: `sessionId=${encodeURIComponent(sessionId)}`
				await requestEmpty(`/api/chat?${query}`, { method: "DELETE" })
			},
			steer: (sessionId: string, content: MessageContent, signal?: AbortSignal, requestId?: string) =>
				request<{ messageId: number; queued?: boolean }>(
					"/api/chat/steer",
					jsonInit("POST", { sessionId, content, requestId }, signal),
				),
			readStream: readChatStream,
			stopRun: async (runId: string) => {
				await requestEmpty(`/api/chat?runId=${encodeURIComponent(runId)}`, { method: "DELETE" })
			},
		},

		playbooks: {
			list: () => request<PlaybookDefinitionEntry[]>("/api/playbooks"),
			get: (id: string) => request<PlaybookPayload>(`/api/playbooks/${encodeURIComponent(id)}`),
			create: (name: string) => request<PlaybookPayload>("/api/playbooks", jsonInit("POST", { name })),
			delete: (id: string) =>
				request<{ ok: true }>(`/api/playbooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
			validate: (id: string) =>
				request<DefinitionLintResult>(`/api/playbooks/${encodeURIComponent(id)}/validate`),
			listFiles: (id: string) => request<PlaybookFileInfo[]>(`/api/playbooks/${encodeURIComponent(id)}/files`),
			getFile: (id: string, name: string) =>
				request<PlaybookFileContent>(
					`/api/playbooks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`,
				),
			saveFile: (id: string, name: string, content: string) =>
				request<PlaybookFileInfo>(
					`/api/playbooks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`,
					jsonInit("PUT", { content }),
				),
			createFile: (id: string, name: string, content = "") =>
				request<PlaybookFileInfo>(
					`/api/playbooks/${encodeURIComponent(id)}/files`,
					jsonInit("POST", { name, content }),
				),
			deleteFile: (id: string, name: string) =>
				request<{ ok: true }>(`/api/playbooks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`, {
					method: "DELETE",
				}),
			saveMeta: (id: string, patch: PlaybookMetaPatch) =>
				request<PlaybookPayload>(`/api/playbooks/${encodeURIComponent(id)}/meta`, jsonInit("PUT", patch)),
			startRun: async (
				id: string,
				options: {
					inputs?: PlaybookInputs
					reasoning_effort?: string | null
					signal?: AbortSignal
				} = {},
			): Promise<ReadableStream<Uint8Array>> => {
				const response = await fetcher(apiUrl(baseUrl, `/api/playbooks/${encodeURIComponent(id)}/run`), {
					...jsonInit("POST", {
						...(options.reasoning_effort !== undefined
							? { reasoning_effort: options.reasoning_effort }
							: {}),
						...(options.inputs ? { inputs: options.inputs } : {}),
					}),
					signal: options.signal,
				})
				if (!response.ok) throw await errorFromResponse(response)
				if (!response.body) throw new ClaraApiError("Empty response", response.status, "")
				return response.body
			},
			reconnectRun: async (id: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | null> => {
				const response = await fetcher(apiUrl(baseUrl, `/api/playbooks/${encodeURIComponent(id)}/run`), {
					signal,
				})
				if (response.status === 204) return null
				if (!response.ok) throw await errorFromResponse(response)
				return response.body
			},
			stopRun: (id: string) => requestEmpty(`/api/playbooks/${encodeURIComponent(id)}/run`, { method: "DELETE" }),
		},

		playbookQueue: {
			enqueue: (
				playbook: string,
				options: {
					inputs?: PlaybookInputs
					title?: string
					dedupeKey?: string
					priority?: number
				} = {},
			) => request<unknown>("/api/playbook-queue", jsonInit("POST", { playbook, ...options })),
		},

		runs: {
			list: (limit = 50) => request<RunListItem[]>(`/api/runs?limit=${limit}`),
			get: (id: string, limit = 200) => request<RunDetail>(`/api/runs/${encodeURIComponent(id)}?limit=${limit}`),
		},

		diagnostics: {
			get: () => request<DiagnosticsResponse>("/api/diagnostics"),
		},

		system: {
			metrics: (signal?: AbortSignal) => request<SystemMetrics>("/api/system/metrics", { signal }),
			setGpuTurbo: (turbo: boolean) =>
				request<SystemGpuPower>("/api/system/gpu-power", {
					...jsonInit("POST", { turbo }),
					signal: AbortSignal.timeout(8000),
				}),
		},

		tools: {
			catalog: () => request<ToolCatalogResponse>("/api/tools"),
		},

		activity: {
			streamUrl: (since = 0) =>
				apiUrl(baseUrl, `/api/activity/stream?since=${encodeURIComponent(String(since))}`),
			openStream: async (since = 0, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> => {
				const response = await fetcher(
					apiUrl(baseUrl, `/api/activity/stream?since=${encodeURIComponent(String(since))}`),
					{
						headers: { Accept: "text/event-stream" },
						signal,
					},
				)
				if (!response.ok) throw await errorFromResponse(response)
				if (!response.body) throw new ClaraApiError("Empty response", response.status, "")
				return response.body
			},
			test: (body: { type?: string; count?: number; channel?: string; text?: string } = {}) =>
				request<{ ok: true; emitted: number; seq: number[] }>("/api/activity/test", jsonInit("POST", body)),
		},

		media: {
			regenerate: (id: string, requestId: string) =>
				request<MediaGenerationJob>(
					`/api/media/${encodeURIComponent(id)}/regenerate`,
					jsonInit("POST", { requestId }),
				),
			generationCatalog: () => request<MediaGenerationCatalog>("/api/media-generations?catalog=1"),
			generations: () => request<{ jobs: MediaGenerationJob[] }>("/api/media-generations"),
			generate: (input: MediaGenerationRequest) =>
				request<MediaGenerationJob>("/api/media-generations", jsonInit("POST", input)),
			generation: (id: string) => request<MediaGenerationJob>(`/api/media-generations/${encodeURIComponent(id)}`),
			cancelGeneration: (id: string) =>
				request<MediaGenerationJob>(`/api/media-generations/${encodeURIComponent(id)}`, { method: "DELETE" }),
			showOnDisplay: (id: string) =>
				request<unknown>("/api/display", jsonInit("POST", { action: "display", mode: "media", asset_id: id })),
			details: (id: string) => request<MediaLibraryDetails>(`/api/media/${encodeURIComponent(id)}?meta=1`),
			preview: (id: string) =>
				request<{ text: string; truncated: boolean }>(`/api/media/${encodeURIComponent(id)}?preview=1`),
			list: (options: MediaLibraryOptions = {}) => {
				const query = new URLSearchParams()
				for (const [key, value] of Object.entries(options)) {
					if (Array.isArray(value)) for (const label of value) query.append(key, String(label))
					else if (value !== undefined) query.set(key, String(value))
				}
				return request<MediaLibraryPage>(`/api/media?${query}`)
			},
			update: (id: string, metadata: MediaUpdate) =>
				request<Asset>(`/api/media/${encodeURIComponent(id)}`, jsonInit("PATCH", metadata)),
			rename: (id: string, filename: string) =>
				request<Asset>(`/api/media/${encodeURIComponent(id)}`, jsonInit("PATCH", { filename })),
			delete: (id: string) => request<{ ok: true }>(`/api/media/${encodeURIComponent(id)}`, { method: "DELETE" }),
		},

		assets: {
			list: (limit = 100) => request<Asset[]>(`/api/assets?limit=${limit}`),
			get: (id: string) => request<Asset>(`/api/assets/${encodeURIComponent(id)}?meta=1`),
			url: (id: string) => apiUrl(baseUrl, `/api/assets/${encodeURIComponent(id)}`),
			upload: async (file: File, source: "upload" | "camera" | "generated" | "tool" = "upload") => {
				const form = new FormData()
				form.set("file", file)
				form.set("source", source)
				const response = await fetcher(apiUrl(baseUrl, "/api/assets"), { method: "POST", body: form })
				if (!response.ok) throw await errorFromResponse(response)
				return (await response.json()) as Asset
			},
		},

		attachments: {
			upload: async (file: File) => {
				const response = await fetcher(apiUrl(baseUrl, "/api/chat/attachments"), {
					method: "POST",
					headers: {
						"Content-Type": file.type || "application/octet-stream",
						"X-Clara-Filename": encodeURIComponent(file.name || "attachment"),
					},
					body: file,
				})
				if (!response.ok) throw await errorFromResponse(response)
				return (await response.json()) as ChatAttachmentPart
			},
		},

		files: {
			list: (path = "") => request<WorkspaceFileList>(`/api/files?path=${encodeURIComponent(path)}`),
			read: (path: string) =>
				request<WorkspaceFileContent>(`/api/files/content?path=${encodeURIComponent(path)}`),
			write: (path: string, content: string) =>
				request<WorkspaceFileEntry>("/api/files/content", jsonInit("PUT", { path, content })),
			action: (body: WorkspaceFileAction) =>
				request<WorkspaceFileEntry | { path: string }>("/api/files", jsonInit("POST", body)),
			upload: async (path: string, files: FileList | File[]) => {
				const form = new FormData()
				form.set("path", path)
				for (const file of Array.from(files)) form.append("files", file)
				const response = await fetcher(apiUrl(baseUrl, "/api/files/upload"), { method: "POST", body: form })
				if (!response.ok) throw await errorFromResponse(response)
				return (await response.json()) as { files: WorkspaceFileEntry[] }
			},
			rawUrl: (path: string) => apiUrl(baseUrl, `/api/files/raw?path=${encodeURIComponent(path)}`),
		},

		memory: {
			songyaList: (query = "", kind = "memories", offset = 0) =>
				request<{ items: SongyaSummary[]; total: number; diagnostics?: { path: string; message: string }[] }>(
					`/api/memory/memories?${new URLSearchParams({ q: query, kind, offset: String(offset) })}`,
				),
			songyaGet: (id: string, source?: string) =>
				request<SongyaRecord>(
					`/api/memory/memories/${encodeURIComponent(id || "_source_")}${source ? `?${new URLSearchParams({ source })}` : ""}`,
				),
			songyaSave: (input: Record<string, unknown>, key: string) =>
				request<{ status: string; data: { status?: string; refs?: Record<string, string> } }>(
					"/api/memory/memories",
					{
						...jsonInit("POST", input),
						headers: { "Content-Type": "application/json", "Idempotency-Key": key },
					},
				),

			preview: (text: string, role: "user" | "assistant" = "user") =>
				request<MemoryRecallPreview>("/api/memory/recall-preview", jsonInit("POST", { text, role })),
			configuration: () => request<MemoryConfiguration>("/api/memory/configuration"),
			stats: () => request<MemoryStats | SongyaMemoryStats>("/api/memory/stats"),
			list: (options: MemoryListOptions = {}) => {
				const params = new URLSearchParams()
				params.set("limit", String(options.limit ?? 25))
				params.set("offset", String(options.offset ?? 0))
				if (options.query?.trim()) params.set("q", options.query.trim())
				for (const [key, value] of Object.entries(options.filters ?? {})) {
					if (Array.isArray(value)) {
						for (const item of value) if (item.trim()) params.append(key, item.trim())
					} else if (value?.trim()) {
						params.set(key, value.trim())
					}
				}
				return request<MemoryListResult>(`/api/memory/memories?${params}`)
			},
			create: (input: MemoryInput) =>
				request<{ id: string; content?: string }>("/api/memory/memories", jsonInit("POST", input)),
			get: (id: string) => request<MemoryRecord>(`/api/memory/memories/${encodeURIComponent(id)}`),
			update: (id: string, input: MemoryUpdateInput) =>
				request<MemoryRecord>(`/api/memory/memories/${encodeURIComponent(id)}`, jsonInit("PATCH", input)),
			reinforce: (id: string, boost = 0.05) =>
				request<{ ok: true }>(
					`/api/memory/memories/${encodeURIComponent(id)}/reinforce`,
					jsonInit("POST", { boost }),
				),
			delete: (id: string) =>
				request<{ ok: true }>(`/api/memory/memories/${encodeURIComponent(id)}`, { method: "DELETE" }),
		},

		health: {
			get: () => request<HealthResponse>("/api/health"),
		},
	}
}

function jsonInit(method: "POST" | "PUT" | "PATCH", body: unknown, signal?: AbortSignal): RequestInit {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		...(signal ? { signal } : {}),
	}
}

function normalizeBaseUrl(value: string | undefined): string {
	return (value ?? "").trim().replace(/\/+$/, "")
}

function apiUrl(baseUrl: string, path: string): string {
	if (!baseUrl) return path
	return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`
}

async function errorFromResponse(response: Response): Promise<ClaraApiError> {
	const body = await response.text()
	let message = body || response.statusText
	try {
		const parsed = JSON.parse(body) as Record<string, unknown>
		if (typeof parsed.message === "string") message = parsed.message
		else if (typeof parsed.error === "string") message = parsed.error
	} catch {
		// Plain text errors are fine.
	}
	return new ClaraApiError(message, response.status, body)
}

async function expectStream(response: Response): Promise<ChatRunStream> {
	if (!response.ok) throw await errorFromResponse(response)
	if (!response.body) throw new ClaraApiError("Empty response", response.status, "")
	return readStreamHeaders(response)
}

function readStreamHeaders(response: Response): ChatRunStream {
	const body = response.body
	if (!body) throw new ClaraApiError("Empty response", response.status, "")
	const assistantMessageId = Number(response.headers.get("X-Assistant-Message-Id") ?? "")
	const originalAssistantMessageId = Number(response.headers.get("X-Chat-Original-Assistant-Message-Id") ?? "")
	return {
		body,
		requiresEndEvent: true,
		runId: response.headers.get("X-Chat-Run-Id"),
		assistantMessageId: Number.isFinite(assistantMessageId) && assistantMessageId > 0 ? assistantMessageId : null,
		originalAssistantMessageId:
			Number.isFinite(originalAssistantMessageId) && originalAssistantMessageId > 0
				? originalAssistantMessageId
				: null,
	}
}

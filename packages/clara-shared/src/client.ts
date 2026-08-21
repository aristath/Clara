import type {
	AgentConfig,
	Asset,
	AuthStatus,
	ChatEmbeddingIndexResult,
	ClaraStatus,
	DefinitionLintResult,
	DiagnosticsResponse,
	CalendarEvent,
	CalendarEventInput,
	HealthResponse,
	Identity,
	IdentityTarget,
	IdentityVersion,
	LocalChatMessage,
	MemoryInput,
	MemoryListOptions,
	MemoryListResult,
	MemoryRecord,
	MemoryStats,
	MemoryUpdateInput,
	Message,
	MessageContent,
	RunListItem,
	RunDetail,
	RunMode,
	ReactionType,
	SchedulerSnapshot,
	SessionRow,
	Settings,
	SkillInput,
	SkillRecord,
	TaskDefinitionEntry,
	TaskFileContent,
	TaskFileInfo,
	TaskMetaPatch,
	TodoItem,
	TodoItemInput,
	TaskPayload,
	ToolCatalogResponse,
	UserProfile,
	UserProfileDetails,
	WorkspaceFileAction,
	WorkspaceFileContent,
	WorkspaceFileEntry,
	WorkspaceFileList,
} from "./types.ts"
import { STRUCTURED_CHAT_STREAM_HEADER, STRUCTURED_CHAT_STREAM_VALUE, readChatStream } from "./streams.ts"

export interface ClaraClientOptions {
	baseUrl?: string
	fetcher?: typeof fetch
}

export interface ChatRunRequest {
	messages: LocalChatMessage[]
	sessionId: string
	temperature?: number
	maxTokens?: number
	agentId?: string | null
	skillId?: string
}

export interface ChatRunStream {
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
	scheduler: SchedulerSnapshot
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

	return {
		baseUrl,

		async bootstrap(): Promise<BootstrapState> {
			const [settings, health, agents, usersState, sessions, scheduler] = await Promise.all([
				request<Settings>("/api/settings"),
				request<HealthResponse>("/api/health"),
				request<AgentConfig[]>("/api/agents"),
				request<{ users: UserProfile[]; activeUserId: string }>("/api/users"),
				request<SessionRow[]>("/api/sessions"),
				request<SchedulerSnapshot>("/api/scheduler"),
			])
			return {
				settings,
				health,
				agents,
				users: usersState.users,
				activeUserId: usersState.activeUserId,
				sessions,
				scheduler,
			}
		},

		settings: {
			get: () => request<Settings>("/api/settings"),
			saveDevice: (settings: Partial<Settings>) =>
				request<{ ok: true }>("/api/settings/device", jsonInit("POST", settings)),
			saveUserPreferences: (settings: Partial<Settings>) =>
				request<{ ok: true }>("/api/settings/user-preferences", jsonInit("POST", settings)),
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
			list: () => request<{ events: CalendarEvent[] }>("/api/events"),
			create: (input: CalendarEventInput) => request<CalendarEvent>("/api/events", jsonInit("POST", input)),
			update: (id: number, patch: Partial<CalendarEventInput>) =>
				request<CalendarEvent>(`/api/events/${id}`, jsonInit("PATCH", patch)),
			remove: (id: number) => request<{ ok: true }>(`/api/events/${id}`, { method: "DELETE" }),
		},

		todos: {
			list: (opts?: { done?: boolean }) => {
				const query = opts?.done === undefined ? "" : `?done=${opts.done}`
				return request<{ todos: TodoItem[] }>(`/api/todos${query}`)
			},
			create: (input: TodoItemInput) => request<TodoItem>("/api/todos", jsonInit("POST", input)),
			update: (id: number, patch: Partial<TodoItemInput>) =>
				request<TodoItem>(`/api/todos/${id}`, jsonInit("PATCH", patch)),
			remove: (id: number) => request<{ ok: true }>(`/api/todos/${id}`, { method: "DELETE" }),
		},

		identity: {
			get: () => request<Identity>("/api/identity"),
			save: (identity: Identity) => request<{ ok: true }>("/api/identity", jsonInit("PUT", identity)),
			versions: (target: IdentityTarget) =>
				request<{ versions: IdentityVersion[] }>(`/api/identity/versions?target=${target}`),
			restore: (target: IdentityTarget, version: number) =>
				request<{ ok: true }>("/api/identity/restore", jsonInit("POST", { target, version })),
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

		sessions: {
			list: (archived = false) => request<SessionRow[]>(`/api/sessions${archived ? "?archived=1" : ""}`),
			create: (name?: string) => request<SessionRow>("/api/sessions", jsonInit("POST", { name })),
			get: (id: string) => request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}`),
			update: (id: string, patch: { name?: string; agent_id?: string | null; archived?: boolean }) =>
				request<SessionRow>(`/api/sessions/${encodeURIComponent(id)}`, jsonInit("PUT", patch)),
			delete: (id: string) =>
				request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
			messages: (id: string) => request<Message[]>(`/api/sessions/${encodeURIComponent(id)}/messages`),
			appendMessage: (id: string, role: "user" | "assistant", content: MessageContent | string) =>
				request<{ id: number; created_at: number }>(
					`/api/sessions/${encodeURIComponent(id)}/messages`,
					jsonInit("POST", { role, content }),
				),
			replaceMessages: (id: string, messages: { role: string; content: MessageContent | string }[]) =>
				request<{ ok: true }>(
					`/api/sessions/${encodeURIComponent(id)}/messages`,
					jsonInit("PUT", { messages }),
				),
			clearMessages: (id: string) =>
				request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/messages`, { method: "DELETE" }),
			compact: (id: string) =>
				request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/compact`, { method: "POST" }),
			reactions: (id: string) =>
				request<Record<number, ReactionType>>(`/api/sessions/${encodeURIComponent(id)}/reactions`),
		},

		messages: {
			setReaction: (id: number, type: ReactionType) =>
				request<{ ok: true }>(`/api/messages/${id}/reaction`, jsonInit("PUT", { type })),
			clearReaction: (id: number) => request<{ ok: true }>(`/api/messages/${id}/reaction`, { method: "DELETE" }),
		},

		chat: {
			start: async (input: ChatRunRequest, signal?: AbortSignal): Promise<ChatRunStream> => {
				const response = await fetcher(apiUrl(baseUrl, "/api/chat"), {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						[STRUCTURED_CHAT_STREAM_HEADER]: STRUCTURED_CHAT_STREAM_VALUE,
					},
					body: JSON.stringify({
						messages: input.messages,
						sessionId: input.sessionId,
						temperature: input.temperature,
						maxTokens: input.maxTokens,
						...(input.agentId ? { agentId: input.agentId } : {}),
						...(input.skillId ? { skillId: input.skillId } : {}),
					}),
					signal,
				})
				return await expectStream(response)
			},
			reconnect: async (sessionId: string, signal?: AbortSignal): Promise<ChatRunStream | null> => {
				const response = await fetcher(
					apiUrl(baseUrl, `/api/chat?sessionId=${encodeURIComponent(sessionId)}`),
					{
						signal,
						headers: { [STRUCTURED_CHAT_STREAM_HEADER]: STRUCTURED_CHAT_STREAM_VALUE },
					},
				)
				if (response.status === 204) return null
				if (!response.ok || !response.body) return null
				return readStreamHeaders(response)
			},
			stop: async (sessionId: string, runId: string | null = null) => {
				const query = runId
					? `runId=${encodeURIComponent(runId)}`
					: `sessionId=${encodeURIComponent(sessionId)}`
				await requestEmpty(`/api/chat?${query}`, { method: "DELETE" })
			},
			steer: (sessionId: string, content: MessageContent, signal?: AbortSignal) =>
				request<{ messageId: number }>("/api/chat/steer", jsonInit("POST", { sessionId, content }, signal)),
			readStream: readChatStream,
			stopRun: async (runId: string) => {
				await requestEmpty(`/api/chat?runId=${encodeURIComponent(runId)}`, { method: "DELETE" })
			},
		},

		tasks: {
			list: () => request<TaskDefinitionEntry[]>("/api/tasks"),
			get: (id: string) => request<TaskPayload>(`/api/tasks/${encodeURIComponent(id)}`),
			create: (name: string) => request<TaskPayload>("/api/tasks", jsonInit("POST", { name })),
			save: (id: string, markdown: string) =>
				request<TaskPayload>(`/api/tasks/${encodeURIComponent(id)}`, jsonInit("PUT", { markdown })),
			delete: (id: string) => request<{ ok: true }>(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" }),
			validate: (id: string) => request<DefinitionLintResult>(`/api/tasks/${encodeURIComponent(id)}/validate`),
			listFiles: (id: string) => request<TaskFileInfo[]>(`/api/tasks/${encodeURIComponent(id)}/files`),
			getFile: (id: string, name: string) =>
				request<TaskFileContent>(`/api/tasks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`),
			saveFile: (id: string, name: string, content: string) =>
				request<TaskFileInfo>(
					`/api/tasks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`,
					jsonInit("PUT", { content }),
				),
			createFile: (id: string, name: string, content = "") =>
				request<TaskFileInfo>(
					`/api/tasks/${encodeURIComponent(id)}/files`,
					jsonInit("POST", { name, content }),
				),
			deleteFile: (id: string, name: string) =>
				request<{ ok: true }>(`/api/tasks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`, {
					method: "DELETE",
				}),
			saveMeta: (id: string, patch: TaskMetaPatch) =>
				request<TaskPayload>(`/api/tasks/${encodeURIComponent(id)}/meta`, jsonInit("PUT", patch)),
			startRun: async (
				id: string,
				mode: RunMode,
				options: { inputs?: Record<string, string>; signal?: AbortSignal } = {},
			): Promise<ReadableStream<Uint8Array>> => {
				const response = await fetcher(apiUrl(baseUrl, `/api/tasks/${encodeURIComponent(id)}/run`), {
					...jsonInit("POST", { mode, ...(options.inputs ? { inputs: options.inputs } : {}) }),
					signal: options.signal,
				})
				if (!response.ok) throw await errorFromResponse(response)
				if (!response.body) throw new ClaraApiError("Empty response", response.status, "")
				return response.body
			},
			reconnectRun: async (id: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | null> => {
				const response = await fetcher(apiUrl(baseUrl, `/api/tasks/${encodeURIComponent(id)}/run`), { signal })
				if (response.status === 204) return null
				if (!response.ok) throw await errorFromResponse(response)
				return response.body
			},
			stopRun: (id: string) => requestEmpty(`/api/tasks/${encodeURIComponent(id)}/run`, { method: "DELETE" }),
		},

		scheduler: {
			get: () => request<SchedulerSnapshot>("/api/scheduler"),
			enqueue: (
				task: string,
				options: {
					inputs?: Record<string, string>
					title?: string
					dedupeKey?: string
					priority?: number
				} = {},
			) => request<unknown>("/api/scheduler", jsonInit("POST", { task, ...options })),
		},

		runs: {
			list: (limit = 50) => request<RunListItem[]>(`/api/runs?limit=${limit}`),
			get: (id: string, limit = 200) => request<RunDetail>(`/api/runs/${encodeURIComponent(id)}?limit=${limit}`),
		},

		diagnostics: {
			get: () => request<DiagnosticsResponse>("/api/diagnostics"),
		},

		tools: {
			catalog: () => request<ToolCatalogResponse>("/api/tools"),
		},

		chatEmbeddings: {
			index: (limit = 1000) =>
				request<ChatEmbeddingIndexResult>("/api/chat-embeddings/index", jsonInit("POST", { limit })),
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

		status: {
			get: () => request<{ status: ClaraStatus }>("/api/status"),
			set: (text: string) =>
				request<{ ok: true; status: ClaraStatus }>("/api/status", jsonInit("POST", { text })),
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
			stats: () => request<MemoryStats>("/api/memory/stats"),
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
		runId: response.headers.get("X-Chat-Run-Id"),
		assistantMessageId: Number.isFinite(assistantMessageId) && assistantMessageId > 0 ? assistantMessageId : null,
		originalAssistantMessageId:
			Number.isFinite(originalAssistantMessageId) && originalAssistantMessageId > 0
				? originalAssistantMessageId
				: null,
	}
}

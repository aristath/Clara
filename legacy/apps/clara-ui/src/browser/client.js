import { CHAT_STREAM_IDLE_TIMEOUT_MS, ChatStreamInterruptedError, readChatStream } from "./streams.js"
export const EXPECTED_USER_HEADER = "X-Clara-Expected-User"
export class ClaraApiError extends Error {
	status
	body
	constructor(message, status, body) {
		super(message)
		this.name = "ClaraApiError"
		this.status = status
		this.body = body
	}
}
export function createClaraClient(options = {}) {
	const fetcher = options.fetcher ?? fetch
	const baseUrl = normalizeBaseUrl(options.baseUrl)
	async function request(path, init) {
		const response = await fetcher(apiUrl(baseUrl, path), init)
		if (!response.ok) throw await errorFromResponse(response)
		return await response.json()
	}
	async function requestEmpty(path, init) {
		const response = await fetcher(apiUrl(baseUrl, path), init)
		if (!response.ok) throw await errorFromResponse(response)
	}
	async function requestChatStream(path, init) {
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
		async bootstrap() {
			const [settings, health, agents, usersState, sessions] = await Promise.all([
				request("/api/settings"),
				request("/api/health"),
				request("/api/agents"),
				request("/api/users"),
				request("/api/sessions"),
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
			modelTemplates: (model) =>
				request(`/api/settings/model-templates${model ? `?model=${encodeURIComponent(model)}` : ""}`),
			saveModelTemplate: (body) => request("/api/settings/model-templates", jsonInit("POST", body)),
			previewModelTemplate: (body) =>
				request("/api/settings/model-templates", jsonInit("POST", { ...body, action: "preview" })),
			get: () => request("/api/settings"),
			normalizeDevice: (settings) => request("/api/settings/device/normalize", jsonInit("POST", settings)),
			compactionModels: () => request("/api/settings/compaction/models"),
			saveDevice: (settings) => request("/api/settings/device", jsonInit("POST", settings)),
			saveUserPreferences: (settings) => request("/api/settings/user-preferences", jsonInit("POST", settings)),
		},
		audio: {
			sounds: () => request("/api/audio/sounds"),
			validateSounds: (sequence, catalog, signal) =>
				request("/api/audio/sounds/validate", { ...jsonInit("POST", { sequence, catalog }), signal }),
			confirmSounds: (catalog) => request("/api/audio/sounds/confirm", jsonInit("POST", catalog)),
			saveSounds: (catalog) => request("/api/audio/sounds", jsonInit("PUT", catalog)),
			previewSounds: (sequence, catalog, signal) =>
				request("/api/audio/sounds/preview", {
					...jsonInit("POST", { sequence, catalog }),
					signal,
				}),
			playSounds: (sequence, catalog, options = {}) =>
				request(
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
			stopSounds: (playbackId) =>
				request(`/api/audio/sounds/playback${playbackId ? `/${encodeURIComponent(playbackId)}` : ""}`, {
					method: "DELETE",
				}),
			breathing: (signal) => request("/api/audio/breathing", { signal }),
			focusVoice: (clientId, sessionId, sequence, claim = false, paused = false) =>
				request("/api/audio/voice/focus", {
					...jsonInit("POST", { clientId, sessionId, sequence, claim, paused }),
					keepalive: true,
				}),
			voiceStatus: (sessionId, clientId) => {
				const query = new URLSearchParams()
				if (sessionId) query.set("sessionId", sessionId)
				if (clientId) query.set("clientId", clientId)
				return request(`/api/audio/voice${query.size ? `?${query}` : ""}`)
			},
			stopVoice: () => request("/api/audio/voice", { method: "DELETE" }),
			inputs: () => request("/api/audio/inputs"),
			testMicrophone: (device) => request("/api/audio/record", jsonInit("POST", { device })),
			stopRecording: () => request("/api/audio/record", { method: "DELETE" }),
			outputs: () => request("/api/audio/outputs"),
			play: (assetId, sessionId) =>
				request("/api/audio/playback", jsonInit("POST", { assetId, ...(sessionId ? { sessionId } : {}) })),
			stop: () => request("/api/audio/playback", { method: "DELETE" }),
			test: (devices) => request("/api/audio/playback", jsonInit("POST", { test: true, devices })),
		},
		auth: {
			status: () => request("/api/auth/status"),
			login: (userId, pin) => request("/api/auth/login", jsonInit("POST", { userId, pin })),
			logout: () => request("/api/auth/logout", { method: "POST" }),
		},
		users: {
			list: () => request("/api/users"),
			setActive: (userId, pin) => request("/api/users/active", jsonInit("POST", { userId, pin })),
			me: () => request("/api/users/me"),
			updateMe: (input) => request("/api/users/me", jsonInit("PUT", input)),
		},
		events: {
			get: (id) => request(`/api/events/${id}`),
			list: () => request("/api/events"),
			create: (input) => request("/api/events", jsonInit("POST", input)),
			update: (id, patch) => request(`/api/events/${id}`, jsonInit("PATCH", patch)),
			remove: (id) => request(`/api/events/${id}`, { method: "DELETE" }),
		},
		calendar: {
			normalize: (input, signal) => request("/api/calendar/normalize", { ...jsonInit("POST", input), signal }),
			syncStatus: () => request("/api/calendar/sync"),
			sync: () => request("/api/calendar/sync", { method: "POST" }),
			preview: (input, signal) => request("/api/calendar/preview", { ...jsonInit("POST", input), signal }),
			list: (opts) => {
				const search = new URLSearchParams()
				if (opts?.query) search.set("q", opts.query)
				if (opts?.from !== undefined) search.set("from", String(opts.from))
				if (opts?.to !== undefined) search.set("to", String(opts.to))
				if (opts?.cursor) search.set("cursor", opts.cursor)
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request(`/api/calendar${query}`, { signal: opts?.signal })
			},
		},
		todos: {
			list: (opts) => {
				const search = new URLSearchParams()
				if (opts?.done !== undefined) search.set("done", String(opts.done))
				if (opts?.query) search.set("q", opts.query)
				if (opts?.archived !== undefined) search.set("archived", String(opts.archived))
				if (opts?.limit !== undefined) search.set("limit", String(opts.limit))
				if (opts?.cursor) search.set("cursor", opts.cursor)
				if (opts?.displayQuery) search.set("display_q", opts.displayQuery)
				if (opts?.related) search.set("related", "1")
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request(`/api/todos${query}`)
			},
			create: (input) => request("/api/todos", jsonInit("POST", input)),
			update: (id, patch) => request(`/api/todos/${id}`, jsonInit("PATCH", patch)),
			remove: (id) => request(`/api/todos/${id}`, { method: "DELETE" }),
		},
		automations: {
			list: (opts) => {
				const search = new URLSearchParams()
				if (opts?.query) search.set("q", opts.query)
				if (opts?.archived) search.set("archived", opts.archived)
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request(`/api/automations${query}`)
			},
			get: (id) => request(`/api/automations/${encodeURIComponent(id)}`),
			create: (input) => request("/api/automations", jsonInit("POST", input)),
			update: (id, expectedRevision, patch) =>
				request(
					`/api/automations/${encodeURIComponent(id)}`,
					jsonInit("PATCH", { ...patch, expected_revision: expectedRevision }),
				),
			archive: (id, expectedRevision) =>
				request(`/api/automations/${encodeURIComponent(id)}?expected_revision=${expectedRevision}`, {
					method: "DELETE",
				}),
			restore: (id, expectedRevision) =>
				request(
					`/api/automations/${encodeURIComponent(id)}/restore`,
					jsonInit("POST", { expected_revision: expectedRevision }),
				),
			history: (id, limit = 50) =>
				request(`/api/automations/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`),
			openRuns: (opts) => {
				const search = new URLSearchParams()
				if (opts?.limit !== undefined) search.set("limit", String(opts.limit))
				const query = search.size > 0 ? `?${search.toString()}` : ""
				return request(`/api/automations/runs${query}`)
			},
			approveRun: (id) =>
				request(`/api/automations/runs/${encodeURIComponent(id)}/approve`, jsonInit("POST", {})),
			denyRun: (id) => request(`/api/automations/runs/${encodeURIComponent(id)}/deny`, jsonInit("POST", {})),
			cancelRun: (id) => request(`/api/automations/runs/${encodeURIComponent(id)}/cancel`, jsonInit("POST", {})),
		},
		mobile: {
			status: () => request("/api/mobile/status"),
			qr: () => request("/api/mobile/qr"),
			devices: () => request("/api/mobile/devices"),
			revokeDevice: (id) => request(`/api/mobile/devices/${id}/revoke`, jsonInit("POST", {})),
			revokeAllDevices: () => request("/api/mobile/devices", jsonInit("POST", {})),
		},
		identity: {
			get: () => request("/api/identity"),
			save: (identity) => request("/api/identity", jsonInit("PUT", identity)),
			versions: (target) => request(`/api/identity/versions?target=${target}`),
			restore: (target, version, expectedVersion) =>
				request("/api/identity/restore", jsonInit("POST", { target, version, expectedVersion })),
		},
		agents: {
			list: () => request("/api/agents"),
		},
		skills: {
			list: () => request("/api/skills"),
			create: (input = {}) => request("/api/skills", jsonInit("POST", input)),
			get: (id) => request(`/api/skills/${encodeURIComponent(id)}`),
			save: (id, input) => request(`/api/skills/${encodeURIComponent(id)}`, jsonInit("PUT", input)),
			delete: (id) =>
				request(`/api/skills/${encodeURIComponent(id)}`, {
					method: "DELETE",
				}),
			reset: (id) => request(`/api/skills/${encodeURIComponent(id)}?reset=1`, { method: "DELETE" }),
		},
		subconscious: {
			control: (signal) => request("/api/subconscious/control", { signal }),
			setEnabled: (enabled) => request("/api/subconscious/control", jsonInit("POST", { enabled })),
			sessions: (signal) => request("/api/subconscious/sessions", { signal }),
			detail: (id, signal) => request(`/api/subconscious/sessions/${encodeURIComponent(id)}`, { signal }),
			context: (id, signal) =>
				request(`/api/subconscious/sessions/${encodeURIComponent(id)}/context`, { signal }),
			job: (id, jobId, signal) =>
				request(`/api/subconscious/sessions/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}`, {
					signal,
				}),
			result: (id, resultId, signal) =>
				request(
					`/api/subconscious/sessions/${encodeURIComponent(id)}/results/${encodeURIComponent(resultId)}`,
					{ signal },
				),
		},
		sessions: {
			prepareRecall: (id, signal) =>
				request(`/api/sessions/${encodeURIComponent(id)}/context`, {
					...jsonInit("POST", {}),
					signal,
				}),
			context: (id, source = "sent", temperature, signal, countTokens = false) =>
				request(
					`/api/sessions/${encodeURIComponent(id)}/context?source=${source}${temperature === undefined ? "" : `&temperature=${temperature}`}${countTokens ? "&count=1" : ""}`,
					{ signal },
				),
			countContext: (id, signal) =>
				request(`/api/sessions/${encodeURIComponent(id)}/context?source=preview&count=only`, { signal }),
			list: (archived = false, limit) => {
				const query = new URLSearchParams()
				if (archived) query.set("archived", "1")
				if (limit !== undefined) query.set("limit", String(limit))
				return request("/api/sessions" + (query.size ? "?" + query.toString() : ""))
			},
			create: (name) => request("/api/sessions", jsonInit("POST", { name })),
			get: (id) => request(`/api/sessions/${encodeURIComponent(id)}`),
			update: (id, patch) => request(`/api/sessions/${encodeURIComponent(id)}`, jsonInit("PUT", patch)),
			markPrivate: (id, password) =>
				request(`/api/sessions/${encodeURIComponent(id)}/privacy`, jsonInit("POST", { password })),
			makePublic: (id) => request(`/api/sessions/${encodeURIComponent(id)}/privacy`, { method: "DELETE" }),
			unlock: (id, password) =>
				request(`/api/sessions/${encodeURIComponent(id)}/unlock`, jsonInit("POST", { password })),
			lock: (id) => request(`/api/sessions/${encodeURIComponent(id)}/unlock`, { method: "DELETE" }),
			delete: (id) => request(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
			messages: (id, signal) =>
				request(`/api/sessions/${encodeURIComponent(id)}/messages`, signal ? { signal } : undefined),
			markRead: (id, messages, signal) =>
				request(`/api/sessions/${encodeURIComponent(id)}/read`, jsonInit("POST", { messages }, signal)),
			queueCompaction: (id, signal) =>
				request(`/api/sessions/${encodeURIComponent(id)}/compaction`, {
					...jsonInit("POST", {}),
					signal,
				}),
			appendMessage: (id, role, content) =>
				request(`/api/sessions/${encodeURIComponent(id)}/messages`, jsonInit("POST", { role, content })),
			replaceMessages: (id, messages, expectedLastMessageId, signal) =>
				request(`/api/sessions/${encodeURIComponent(id)}/messages`, {
					...jsonInit("PUT", { messages, expectedLastMessageId }),
					...(signal ? { signal } : {}),
				}),
			clearMessages: (id) => request(`/api/sessions/${encodeURIComponent(id)}/messages`, { method: "DELETE" }),
			reactions: (id, signal) =>
				request(`/api/sessions/${encodeURIComponent(id)}/reactions`, signal ? { signal } : undefined),
		},
		messages: {
			setReaction: (id, type) => request(`/api/messages/${id}/reaction`, jsonInit("PUT", { type })),
			clearReaction: (id) => request(`/api/messages/${id}/reaction`, { method: "DELETE" }),
		},
		chat: {
			queue: (sessionId) => request(`/api/chat/queue?sessionId=${encodeURIComponent(sessionId)}`),
			enqueue: (input) => request("/api/chat/queue", jsonInit("POST", input)),
			retryQueued: (sessionId, retryId) => request("/api/chat/queue", jsonInit("POST", { sessionId, retryId })),
			start: async (input, signal) => {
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
			reconnect: async (sessionId, signal, options = {}) => {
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
			stop: async (sessionId, runId = null) => {
				const query = runId
					? `runId=${encodeURIComponent(runId)}`
					: `sessionId=${encodeURIComponent(sessionId)}`
				await requestEmpty(`/api/chat?${query}`, { method: "DELETE" })
			},
			steer: (sessionId, content, signal, requestId) =>
				request("/api/chat/steer", jsonInit("POST", { sessionId, content, requestId }, signal)),
			readStream: readChatStream,
			stopRun: async (runId) => {
				await requestEmpty(`/api/chat?runId=${encodeURIComponent(runId)}`, { method: "DELETE" })
			},
		},
		playbooks: {
			list: () => request("/api/playbooks"),
			get: (id) => request(`/api/playbooks/${encodeURIComponent(id)}`),
			create: (name) => request("/api/playbooks", jsonInit("POST", { name })),
			delete: (id) => request(`/api/playbooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
			validate: (id) => request(`/api/playbooks/${encodeURIComponent(id)}/validate`),
			listFiles: (id) => request(`/api/playbooks/${encodeURIComponent(id)}/files`),
			getFile: (id, name) =>
				request(`/api/playbooks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`),
			saveFile: (id, name, content) =>
				request(
					`/api/playbooks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`,
					jsonInit("PUT", { content }),
				),
			createFile: (id, name, content = "") =>
				request(`/api/playbooks/${encodeURIComponent(id)}/files`, jsonInit("POST", { name, content })),
			deleteFile: (id, name) =>
				request(`/api/playbooks/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`, {
					method: "DELETE",
				}),
			saveMeta: (id, patch) => request(`/api/playbooks/${encodeURIComponent(id)}/meta`, jsonInit("PUT", patch)),
			startRun: async (id, options = {}) => {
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
			reconnectRun: async (id, signal) => {
				const response = await fetcher(apiUrl(baseUrl, `/api/playbooks/${encodeURIComponent(id)}/run`), {
					signal,
				})
				if (response.status === 204) return null
				if (!response.ok) throw await errorFromResponse(response)
				return response.body
			},
			stopRun: (id, runId) =>
				requestEmpty(
					`/api/playbooks/${encodeURIComponent(id)}/run${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`,
					{ method: "DELETE" },
				),
		},
		playbookQueue: {
			enqueue: (playbook, options = {}) =>
				request("/api/playbook-queue", jsonInit("POST", { playbook, ...options })),
		},
		runs: {
			list: (limit = 50) => request(`/api/runs?limit=${limit}`),
			get: (id, limit = 200) => request(`/api/runs/${encodeURIComponent(id)}?limit=${limit}`),
		},
		diagnostics: {
			get: () => request("/api/diagnostics"),
		},
		system: {
			metrics: (signal) => request("/api/system/metrics", { signal }),
			setGpuTurbo: (turbo) =>
				request("/api/system/gpu-power", {
					...jsonInit("POST", { turbo }),
					signal: AbortSignal.timeout(8000),
				}),
		},
		tools: {
			catalog: () => request("/api/tools"),
		},
		activity: {
			streamUrl: (since = 0) =>
				apiUrl(baseUrl, `/api/activity/stream?since=${encodeURIComponent(String(since))}`),
			openStream: async (since = 0, signal) => {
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
			test: (body = {}) => request("/api/activity/test", jsonInit("POST", body)),
		},
		media: {
			regenerate: (id, requestId) =>
				request(`/api/media/${encodeURIComponent(id)}/regenerate`, jsonInit("POST", { requestId })),
			generationCatalog: () => request("/api/media-generations?catalog=1"),
			generations: () => request("/api/media-generations"),
			generate: (input) => request("/api/media-generations", jsonInit("POST", input)),
			generation: (id) => request(`/api/media-generations/${encodeURIComponent(id)}`),
			cancelGeneration: (id) => request(`/api/media-generations/${encodeURIComponent(id)}`, { method: "DELETE" }),
			showOnDisplay: (id) =>
				request("/api/display", jsonInit("POST", { action: "display", mode: "media", asset_id: id })),
			details: (id) => request(`/api/media/${encodeURIComponent(id)}?meta=1`),
			preview: (id) => request(`/api/media/${encodeURIComponent(id)}?preview=1`),
			list: (options = {}) => {
				const query = new URLSearchParams()
				for (const [key, value] of Object.entries(options)) {
					if (Array.isArray(value)) for (const label of value) query.append(key, String(label))
					else if (value !== undefined) query.set(key, String(value))
				}
				return request(`/api/media?${query}`)
			},
			update: (id, metadata) => request(`/api/media/${encodeURIComponent(id)}`, jsonInit("PATCH", metadata)),
			rename: (id, filename) => request(`/api/media/${encodeURIComponent(id)}`, jsonInit("PATCH", { filename })),
			delete: (id) => request(`/api/media/${encodeURIComponent(id)}`, { method: "DELETE" }),
		},
		assets: {
			list: (limit = 100) => request(`/api/assets?limit=${limit}`),
			get: (id) => request(`/api/assets/${encodeURIComponent(id)}?meta=1`),
			url: (id) => apiUrl(baseUrl, `/api/assets/${encodeURIComponent(id)}`),
			upload: async (file, source = "upload") => {
				const form = new FormData()
				form.set("file", file)
				form.set("source", source)
				const response = await fetcher(apiUrl(baseUrl, "/api/assets"), { method: "POST", body: form })
				if (!response.ok) throw await errorFromResponse(response)
				return await response.json()
			},
		},
		attachments: {
			upload: async (file) => {
				const response = await fetcher(apiUrl(baseUrl, "/api/chat/attachments"), {
					method: "POST",
					headers: {
						"Content-Type": file.type || "application/octet-stream",
						"X-Clara-Filename": encodeURIComponent(file.name || "attachment"),
					},
					body: file,
				})
				if (!response.ok) throw await errorFromResponse(response)
				return await response.json()
			},
		},
		files: {
			list: (path = "") => request(`/api/files?path=${encodeURIComponent(path)}`),
			read: (path) => request(`/api/files/content?path=${encodeURIComponent(path)}`),
			write: (path, content) => request("/api/files/content", jsonInit("PUT", { path, content })),
			action: (body) => request("/api/files", jsonInit("POST", body)),
			upload: async (path, files) => {
				const form = new FormData()
				form.set("path", path)
				for (const file of Array.from(files)) form.append("files", file)
				const response = await fetcher(apiUrl(baseUrl, "/api/files/upload"), { method: "POST", body: form })
				if (!response.ok) throw await errorFromResponse(response)
				return await response.json()
			},
			rawUrl: (path) => apiUrl(baseUrl, `/api/files/raw?path=${encodeURIComponent(path)}`),
		},
		memory: {
			songyaList: (query = "", kind = "memories", offset = 0) =>
				request(`/api/memory/memories?${new URLSearchParams({ q: query, kind, offset: String(offset) })}`),
			songyaGet: (id, source) =>
				request(
					`/api/memory/memories/${encodeURIComponent(id || "_source_")}${source ? `?${new URLSearchParams({ source })}` : ""}`,
				),
			songyaSave: (input, key) =>
				request("/api/memory/memories", {
					...jsonInit("POST", input),
					headers: { "Content-Type": "application/json", "Idempotency-Key": key },
				}),
			preview: (text, role = "user") => request("/api/memory/recall-preview", jsonInit("POST", { text, role })),
			configuration: () => request("/api/memory/configuration"),
			stats: () => request("/api/memory/stats"),
		},
		health: {
			get: () => request("/api/health"),
		},
	}
}
function jsonInit(method, body, signal) {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		...(signal ? { signal } : {}),
	}
}
function normalizeBaseUrl(value) {
	return (value ?? "").trim().replace(/\/+$/, "")
}
function apiUrl(baseUrl, path) {
	if (!baseUrl) return path
	return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`
}
async function errorFromResponse(response) {
	const body = await response.text()
	let message = body || response.statusText
	try {
		const parsed = JSON.parse(body)
		if (typeof parsed.message === "string") message = parsed.message
		else if (typeof parsed.error === "string") message = parsed.error
	} catch {
		// Plain text errors are fine.
	}
	return new ClaraApiError(message, response.status, body)
}
async function expectStream(response) {
	if (!response.ok) throw await errorFromResponse(response)
	if (!response.body) throw new ClaraApiError("Empty response", response.status, "")
	return readStreamHeaders(response)
}
function readStreamHeaders(response) {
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

import {
	ClaraApiError,
	deviceSettingsFromSettings,
	displayText,
	errorMessage,
	firstNonEmpty,
	isAbortError,
	messageContentFromTextAndAttachments,
	messageHasContent,
	normalizeContent,
	parseSlashCommand,
	SLASH_COMMANDS,
	setTextPart,
	textContent,
	type ChatContextUsage,
	type ActiveContextSummary,
	type ChatAttachmentPart,
	type ChatRunStream,
	type LocalChatMessage,
	type MessageContent,
	type Message,
	type ReactionType,
} from "@clara/shared"
import { notifications } from "@mantine/notifications"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { clara } from "@/client"
import { ErrorPane, LoadingPane } from "@/components/DataState"
import { queryKeys } from "@/query-keys"
import { useSetHeaderActions } from "@/shell/header-actions"
import { Text } from "@/ui"
import { ChatActions } from "./ChatActions"
import { useVoiceFocus } from "./use-voice-focus"
import { useVoiceStatus } from "./use-voice-status"
import { ChatSettingsSheet } from "./ChatSettingsSheet"
import { Composer } from "./composer/Composer"
import { SlashPanel } from "./composer/SlashPanel"
import { SlashSuggestions } from "./composer/SlashSuggestions"
import type { CommandPanelMode, SlashItem } from "./composer/slash-types"
import { MessageList } from "./messages/MessageList"
import { hasMessageBody, messageFromRow, steerSplitRows } from "./message-utils"
import { DeleteSessionModal } from "./sessions/DeleteSessionModal"
import { RenameSessionModal } from "./sessions/RenameSessionModal"
import { PrivacySessionModal } from "./sessions/PrivacySessionModal"
import { useSessions } from "./session-context"
import "./chat.css"

// ".v2" intentionally abandons the legacy "clara.chatTemperature" key. A reader bug
// (Number(null) === 0) cemented temperature 0 into every browser that never touched the
// slider, so the old stored value is untrustworthy — drop it and let the 0.7 default apply.
const TEMPERATURE_KEY = "clara.chatTemperature.v2"
const CONTEXT_USAGE_KEY = "clara.chatContextUsage"
const DEFAULT_TEMPERATURE = 0.7

interface StreamTarget {
	assistantId: number | null
	clientKey: string
	removeOnEmpty: boolean
}

interface PendingUpload {
	files: File[]
	promise: Promise<ChatAttachmentPart[]>
}

interface QueuedMessage {
	key: string
	sessionId: string | null
	text: string
	attachments: ChatAttachmentPart[]
	uploads: PendingUpload[]
	agentId: string | null
	persistedId?: number
	error?: string
}

interface SendChatMessageOptions {
	preserveComposer?: boolean
	onAccepted?: () => void
	persistedId?: number
	onPersisted?: (id: number) => void
	skillId?: string
	attachmentOverride?: ChatAttachmentPart[]
	existingOverride?: LocalChatMessage[]
	targetSessionId?: string
	agentId?: string | null
	contentOverride?: MessageContent
}

export function ChatScreen() {
	const queryClient = useQueryClient()
	const setHeaderActions = useSetHeaderActions()
	const session = useSessions()
	const activeId = session.activeId
	const activeSession = session.activeSession
	const voiceSessionId = activeSession?.locked || activeSession?.archived_at ? null : (activeSession?.id ?? null)
	const {
		clientId: voiceClientId,
		paused: voicePaused,
		togglePaused: toggleVoicePaused,
	} = useVoiceFocus(voiceSessionId)
	const voiceStatus = useVoiceStatus(
		voiceSessionId,
		voiceClientId,
		(activeSession?.listening_mode ?? "disabled") !== "disabled",
	)
	const archivedMode = session.archivedMode

	const [draft, setDraft] = useState("")
	const draftRef = useRef("")
	const attachmentsRef = useRef<ChatAttachmentPart[]>([])
	// Keep each session's optimistic and live transcript independently. A single
	// message array is not enough: creating/selecting a session and navigating
	// during a run are asynchronous, and either transition used to overwrite the
	// active stream with another session's query snapshot.
	const [messagesBySession, setMessagesBySession] = useState<Record<string, LocalChatMessage[]>>({})
	const [reactions, setReactions] = useState<Record<number, ReactionType>>({})
	const [editingIndex, setEditingIndex] = useState<number | null>(null)
	const [editContent, setEditContent] = useState("")
	const [temperature, setTemperature] = useState(() => readStoredTemperature())
	const [runningSessions, setRunningSessions] = useState<Set<string>>(() => new Set())
	const [startingSessions, setStartingSessions] = useState<Set<string>>(() => new Set())
	const [runIds, setRunIds] = useState<Record<string, string | null>>({})
	const [streamErrors, setStreamErrors] = useState<Record<string, string>>({})
	const [commandPanel, setCommandPanel] = useState<CommandPanelMode>(null)
	const [commandBusy, setCommandBusy] = useState(false)
	const [commandStatus, setCommandStatus] = useState<{ kind: "info" | "error"; text: string } | null>(null)
	const [pendingAttachments, setPendingAttachments] = useState<ChatAttachmentPart[]>([])
	const [uploadError, setUploadError] = useState("")
	const [contextUsageByRunSession, setContextUsageByRunSession] = useState<Record<string, ChatContextUsage>>({})
	const [contextUsageBySession, setContextUsageBySession] = useState<Record<string, number>>(() =>
		loadContextUsageCache(),
	)
	const [settingsOpen, setSettingsOpen] = useState(false)
	const [renameTarget, setRenameTarget] = useState(activeSession)
	const [showRename, setShowRename] = useState(false)
	const [showDelete, setShowDelete] = useState(false)
	const [privacyTarget, setPrivacyTarget] = useState(activeSession)
	const [privacyMode, setPrivacyMode] = useState<"protect" | "unlock">("protect")
	const [showPrivacy, setShowPrivacy] = useState(false)
	const [queuedSteerKeysBySession, setQueuedSteerKeysBySession] = useState<Record<string, Set<string>>>({})
	const [queuedSteerIdsBySession, setQueuedSteerIdsBySession] = useState<Record<string, Set<number>>>({})

	const abortControllersRef = useRef(new Map<string, AbortController>())
	const viewportRef = useRef<HTMLDivElement>(null)
	const followLatestRef = useRef(true)
	const followedSessionRef = useRef<string | null>(null)
	const activeIdRef = useRef<string | null>(null)
	const runningSessionsRef = useRef(new Set<string>())
	const reconnectSessionsRef = useRef(new Set<string>())
	const runGenerationsRef = useRef(new Map<string, number>())
	const dirtyTranscriptsRef = useRef(new Set<string>())
	const preparingSendRef = useRef(new Set<string>())
	const creatingSessionRef = useRef<Promise<string> | null>(null)
	const outboxRef = useRef<QueuedMessage[]>([])
	const [outbox, setOutbox] = useState<QueuedMessage[]>([])
	const queueWorkersRef = useRef(new Set<string>())
	const pendingUploadsRef = useRef<PendingUpload[]>([])
	const [uploadCount, setUploadCount] = useState(0)
	const queueDisposedRef = useRef(false)
	const queueDrainRef = useRef<() => void>(() => {
		/* Installed by the queue lifecycle effect. */
	})
	const queueAllowedRef = useRef<(id: string) => boolean>(() => false)
	const steerRequestRef = useRef(new Map<string, string>())
	const sessionIdleWaitersRef = useRef(new Map<string, Set<(idle: boolean) => void>>())
	const failedDraftsRef = useRef(new Map<string, { text: string; attachments: ChatAttachmentPart[] }>())
	const updateFollowLatest = useCallback((event: Event) => {
		followLatestRef.current = isChatViewportNearBottom(event.currentTarget as HTMLDivElement)
	}, [])
	const bindChatViewport = useCallback(
		(viewport: HTMLDivElement | null) => {
			const previous = viewportRef.current
			if (previous === viewport) return
			previous?.removeEventListener("scroll", updateFollowLatest)
			viewportRef.current = viewport
			if (viewport) {
				followLatestRef.current = isChatViewportNearBottom(viewport)
				viewport.addEventListener("scroll", updateFollowLatest, { passive: true })
			}
		},
		[updateFollowLatest],
	)
	const activeRunning = Boolean(activeId && runningSessions.has(activeId))
	const activeStarting = Boolean(activeId && startingSessions.has(activeId))
	const isRunning = activeRunning || activeStarting
	const streamError = activeId ? (streamErrors[activeId] ?? "") : ""
	const contextUsage = activeId ? (contextUsageByRunSession[activeId] ?? null) : null
	const queuedSteerKeys = activeId ? (queuedSteerKeysBySession[activeId] ?? new Set<string>()) : new Set<string>()
	const queuedSteerIds = activeId ? (queuedSteerIdsBySession[activeId] ?? new Set<number>()) : new Set<number>()
	const messages = useMemo(
		() => (activeId && !activeSession?.locked ? (messagesBySession[activeId] ?? []) : []),
		[activeId, activeSession?.locked, messagesBySession],
	)

	const settingsQuery = useQuery({ queryKey: queryKeys.settings, queryFn: () => clara.settings.get() })
	const healthQuery = useQuery({ queryKey: queryKeys.health, queryFn: () => clara.health.get() })
	const skillsQuery = useQuery({ queryKey: queryKeys.skills, queryFn: () => clara.skills.list(), staleTime: 60_000 })

	const messagesQuery = useQuery({
		queryKey: queryKeys.sessions.messages(activeId),
		queryFn: () =>
			activeId
				? loadSessionMessages(activeId)
				: Promise.resolve({ messages: [], reactions: {}, contextSummaries: [] }),
		enabled: Boolean(activeId && !activeSession?.locked),
		staleTime: isRunning ? Infinity : 0,
	})

	function uploadFiles(files: File[]) {
		const upload: PendingUpload = {
			files,
			promise: Promise.all(files.map((file) => clara.attachments.upload(file))),
		}
		pendingUploadsRef.current.push(upload)
		setUploadCount((count) => count + 1)
		setUploadError("")
		void upload.promise
			.then(
				(attachments) => {
					if (pendingUploadsRef.current.includes(upload))
						setPendingAttachments((current) => [...current, ...attachments])
				},
				(error) => {
					if (pendingUploadsRef.current.includes(upload)) setUploadError(errorMessage(error))
				},
			)
			.finally(() => {
				pendingUploadsRef.current = pendingUploadsRef.current.filter((item) => item !== upload)
				setUploadCount((count) => count - 1)
			})
	}

	const saveDefaultModel = useMutation({
		mutationFn: async (model: string) => {
			const settings = settingsQuery.data ?? (await clara.settings.get())
			await clara.settings.saveDevice(deviceSettingsFromSettings(settings, { defaultModel: model }))
			return model
		},
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.settings }),
				queryClient.invalidateQueries({ queryKey: queryKeys.health }),
				queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap }),
			])
		},
		onError: (error) =>
			notifications.show({ color: "red", title: "Model switch failed", message: errorMessage(error) }),
	})

	// Settings retain their access/busy guards; the composer always accepts queued sends.
	const chatInputDisabled = archivedMode || Boolean(activeSession?.locked) || activeStarting || commandBusy

	useLayoutEffect(() => {
		draftRef.current = draft
		attachmentsRef.current = pendingAttachments
	}, [draft, pendingAttachments])

	useEffect(() => {
		queueAllowedRef.current = (id) => {
			const target = session.sessions.find((chat) => chat.id === id)
			return Boolean(target && !target.locked && !target.archived_at && !commandBusy)
		}
		queueDrainRef.current = drainQueue
		queueDrainRef.current()
	})

	useEffect(() => {
		activeIdRef.current = activeId
	}, [activeId])

	useEffect(() => {
		window.localStorage.setItem(TEMPERATURE_KEY, String(temperature))
	}, [temperature])

	// Load the active session's messages and reconnect to any in-progress run. Kept as an
	// effect (not the render-phase data-sync remedy) because it drives the streaming-reconnect
	// lifecycle defined below; restructuring it risks regressing the primary chat feature.
	/* eslint-disable react-hooks/set-state-in-effect -- streaming reconnect lifecycle; reconnectActiveRun is declared below */
	useEffect(() => {
		if (!activeId) {
			setReactions({})
			setEditingIndex(null)
			return
		}
		if (activeSession?.locked) {
			setReactions({})
			setEditingIndex(null)
			return
		}
		const failedDraft = failedDraftsRef.current.get(activeId)
		if (failedDraft) {
			failedDraftsRef.current.delete(activeId)
			setDraft(failedDraft.text)
			setPendingAttachments(failedDraft.attachments)
		}
		if (runningSessions.has(activeId)) {
			// The session-scoped local transcript kept receiving the stream while it
			// was off-screen. Do not replace it with an older persisted snapshot.
			return
		}
		if (!messagesQuery.data) {
			// Switched to a not-yet-loaded session: clear so the previous chat never lingers.
			setReactions({})
			setEditingIndex(null)
			return
		}
		if (dirtyTranscriptsRef.current.has(activeId)) return
		setSessionMessages(activeId, messagesQuery.data.messages.map(messageFromRow))
		setReactions(messagesQuery.data.reactions)
		setEditingIndex(null)
		if (!archivedMode && !runningSessions.has(activeId)) void reconnectActiveRun(activeId)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- reconnect lifecycle is intentionally owned by this effect
	}, [activeId, activeSession?.locked, archivedMode, messagesQuery.data, runningSessions])
	/* eslint-enable react-hooks/set-state-in-effect */

	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState !== "visible") return
			const sessionId = activeIdRef.current
			if (!sessionId || runningSessionsRef.current.has(sessionId)) return
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			void refreshSessionTranscript(sessionId)
			void reconnectActiveRun(sessionId)
		}
		window.addEventListener("focus", refresh)
		document.addEventListener("visibilitychange", refresh)
		return () => {
			window.removeEventListener("focus", refresh)
			document.removeEventListener("visibilitychange", refresh)
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- reconnect lifecycle is intentionally owned by this effect
	}, [queryClient])

	useLayoutEffect(() => {
		const viewport = viewportRef.current
		if (!viewport) return
		if (activeId !== followedSessionRef.current) {
			followedSessionRef.current = activeId
			followLatestRef.current = true
		}
		if (followLatestRef.current) viewport.scrollTop = viewport.scrollHeight
	}, [activeId, messages, activeRunning])

	useEffect(() => {
		const controllers = abortControllersRef.current
		const idleWaiters = sessionIdleWaitersRef.current
		queueDisposedRef.current = false
		return () => {
			queueDisposedRef.current = true
			for (const controller of controllers.values()) controller.abort()
			controllers.clear()
			for (const waiters of idleWaiters.values()) for (const resolve of waiters) resolve(false)
			idleWaiters.clear()
		}
	}, [])

	// Render the chat's actions into the shared top bar instead of a separate row.
	// Handlers are intentionally omitted from deps: they're recreated each render but
	// stay valid, and including them would loop (the registration re-renders this tree).
	useEffect(() => {
		setHeaderActions(
			<ChatActions
				hasActiveSession={Boolean(activeSession)}
				archived={archivedMode}
				disabled={isRunning || session.isMutating}
				private={activeSession?.private ?? false}
				locked={activeSession?.locked ?? false}
				onNewChat={() => void session.create()}
				onMakePrivate={() => {
					setPrivacyTarget(activeSession)
					setPrivacyMode("protect")
					setShowPrivacy(true)
				}}
				onMakePublic={() => {
					if (!activeSession) return
					void session.makePublic(activeSession.id).catch((error) =>
						notifications.show({
							color: "red",
							title: "Chat privacy failed",
							message: errorMessage(error),
						}),
					)
				}}
				onUnlock={() => {
					setPrivacyTarget(activeSession)
					setPrivacyMode("unlock")
					setShowPrivacy(true)
				}}
				onLock={() => {
					if (!activeSession) return
					void session.lock(activeSession.id).catch((error) =>
						notifications.show({
							color: "red",
							title: "Chat privacy failed",
							message: errorMessage(error),
						}),
					)
				}}
				onRename={openRename}
				onClear={() => void clearCurrentChat()}
				onCompact={() => void compactCurrentChat()}
				onOpenSettings={() => setSettingsOpen(true)}
				onArchiveToggle={() => activeSession && void session.setArchived(activeSession.id, !archivedMode)}
				onDelete={() => setShowDelete(true)}
			/>,
		)
		return () => setHeaderActions(null)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- handlers omitted on purpose; see note above
	}, [setHeaderActions, activeSession, activeId, archivedMode, isRunning, session.isMutating, messages.length])

	const defaultModel = settingsQuery.data?.defaultModel ?? ""
	const modelOptions = useMemo(() => {
		const models = healthQuery.data?.llm?.models ?? []
		return [...new Set([defaultModel, ...models].filter(Boolean))]
	}, [defaultModel, healthQuery.data?.llm?.models])
	const configuredContextSize = settingsQuery.data?.contextSize
	const modelContexts = healthQuery.data?.llm?.modelContexts
	const modelContextWindow = useMemo(() => {
		const configured = configuredContextSize && configuredContextSize > 0 ? configuredContextSize : null
		const discovered = defaultModel ? (modelContexts?.[defaultModel] ?? null) : null
		if (configured && discovered) return Math.min(configured, discovered)
		return configured ?? discovered
	}, [defaultModel, modelContexts, configuredContextSize])
	const enabledSkills = useMemo(
		() =>
			(skillsQuery.data ?? [])
				.filter((skill) => skill.disabled !== true)
				.sort((a, b) => a.id.localeCompare(b.id)),
		[skillsQuery.data],
	)
	const slashItems = useMemo<SlashItem[]>(
		() => [
			...SLASH_COMMANDS.map((command) => ({ kind: "command" as const, ...command })),
			...enabledSkills.map((skill) => ({
				kind: "skill" as const,
				name: skill.id,
				usage: `/${skill.id} <request>`,
				description: skill.description || skill.name,
				skill,
			})),
		],
		[enabledSkills],
	)
	const slashDraft = draft.trimStart().startsWith("/") ? draft.trimStart() : ""
	const slashSuggestions = useMemo(() => {
		// The composer is a steering input while a run is active; "/" is plain text there.
		if (activeRunning || !slashDraft || commandPanel) return []
		const query = slashDraft.slice(1).split(/\s+/, 1)[0].toLowerCase()
		return slashItems.filter((item) => item.name.toLowerCase().startsWith(query))
	}, [commandPanel, activeRunning, slashDraft, slashItems])

	const contextUsedTokens = contextUsage?.totalTokens ?? (activeId ? (contextUsageBySession[activeId] ?? null) : null)
	const contextDetail =
		contextUsedTokens === null
			? "No context usage reported yet"
			: modelContextWindow
				? `${contextUsedTokens.toLocaleString()} of ${modelContextWindow.toLocaleString()} tokens`
				: `${contextUsedTokens.toLocaleString()} tokens`

	if (session.isLoading) return <LoadingPane label="Loading chat" />
	if (session.isError) return <ErrorPane error={session.error} onRetry={session.refetch} />

	function setSessionMessages(
		sessionId: string,
		next: LocalChatMessage[] | ((current: LocalChatMessage[]) => LocalChatMessage[]),
	) {
		setMessagesBySession((current) => {
			const previous = current[sessionId] ?? []
			const value = typeof next === "function" ? next(previous) : next
			return value === previous ? current : { ...current, [sessionId]: value }
		})
	}

	function markSessionTranscriptDirty(sessionId: string) {
		dirtyTranscriptsRef.current.add(sessionId)
	}

	function setSessionRunning(sessionId: string, running: boolean) {
		if (runningSessionsRef.current.has(sessionId) === running) return
		if (running) runningSessionsRef.current.add(sessionId)
		else {
			runningSessionsRef.current.delete(sessionId)
			const waiters = sessionIdleWaitersRef.current.get(sessionId)
			sessionIdleWaitersRef.current.delete(sessionId)
			for (const resolve of waiters ?? []) resolve(true)
		}
		setRunningSessions(new Set(runningSessionsRef.current))
	}

	function waitForSessionIdle(sessionId: string): Promise<boolean> {
		if (!runningSessionsRef.current.has(sessionId)) return Promise.resolve(true)
		return new Promise((resolve) => {
			const waiters = sessionIdleWaitersRef.current.get(sessionId) ?? new Set<(idle: boolean) => void>()
			waiters.add(resolve)
			sessionIdleWaitersRef.current.set(sessionId, waiters)
		})
	}

	function setSessionStarting(sessionId: string, starting: boolean) {
		setStartingSessions((current) => {
			const next = new Set(current)
			if (starting) next.add(sessionId)
			else next.delete(sessionId)
			return next
		})
	}

	function setSessionRunId(sessionId: string, value: string | null) {
		setRunIds((current) => ({ ...current, [sessionId]: value }))
	}

	function setSessionStreamError(sessionId: string, value: string) {
		setStreamErrors((current) => ({ ...current, [sessionId]: value }))
	}

	function updateQueuedSteerKeys(sessionId: string, update: (current: Set<string>) => Set<string>) {
		setQueuedSteerKeysBySession((current) => ({
			...current,
			[sessionId]: update(current[sessionId] ?? new Set()),
		}))
	}

	function updateQueuedSteerIds(sessionId: string, update: (current: Set<number>) => Set<number>) {
		setQueuedSteerIdsBySession((current) => ({
			...current,
			[sessionId]: update(current[sessionId] ?? new Set()),
		}))
	}

	async function refreshSessionTranscript(sessionId: string): Promise<void> {
		try {
			const loaded = await loadSessionMessages(sessionId)
			dirtyTranscriptsRef.current.delete(sessionId)
			queryClient.setQueryData(queryKeys.sessions.messages(sessionId), loaded)
			setSessionMessages(sessionId, loaded.messages.map(messageFromRow))
			if (activeIdRef.current === sessionId) setReactions(loaded.reactions)
		} catch (error) {
			// Keep the complete optimistic/live transcript when reconciliation fails;
			// a later focus refresh can retry without making visible state regress.
			console.error("Chat transcript refresh failed:", error)
		}
	}

	async function ensureSession(): Promise<string> {
		if (activeIdRef.current) return activeIdRef.current
		creatingSessionRef.current ??= session
			.create()
			.then((created) => {
				activeIdRef.current = created.id
				for (const item of outboxRef.current) item.sessionId ??= created.id
				setOutbox([...outboxRef.current])
				return created.id
			})
			.finally(() => {
				creatingSessionRef.current = null
			})
		return creatingSessionRef.current
	}

	function updateOutbox() {
		setOutbox([...outboxRef.current])
	}

	function sendMessage() {
		const text = draftRef.current.trim()
		const attachments = attachmentsRef.current
		const uploadingAtSend = pendingUploadsRef.current.length > 0
		if (!text && attachments.length === 0 && pendingUploadsRef.current.length === 0) return
		outboxRef.current.push({
			key: `queued-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			sessionId: activeIdRef.current,
			text,
			attachments: [...attachments],
			uploads: [...pendingUploadsRef.current],
			agentId: firstNonEmpty(activeSession?.agent_id) ?? null,
		})
		pendingUploadsRef.current = []
		draftRef.current = ""
		attachmentsRef.current = []
		setDraft("")
		setPendingAttachments([])
		setUploadError("")
		setEditingIndex(null)
		setCommandPanel(null)
		setCommandStatus(null)
		updateOutbox()
		const parsed = parseSlashCommand(text)
		const localCommand =
			attachments.length === 0 &&
			!uploadingAtSend &&
			parsed &&
			["new", "sessions", "model", "clear", "compact", "help"].includes(parsed.name)
		if (!activeIdRef.current && !localCommand) {
			void ensureSession().catch((error) => {
				const first = outboxRef.current.find((item) => !item.sessionId)
				if (first) first.error = errorMessage(error)
				updateOutbox()
			})
		}
		queueDrainRef.current()
	}

	function drainQueue() {
		if (queueDisposedRef.current) return
		const seen = new Set<string>()
		for (const item of outboxRef.current) {
			const key = item.sessionId ?? "new-session"
			if (seen.has(key)) continue
			seen.add(key)
			if (queueWorkersRef.current.has(item.key) || item.error) continue
			// Locked and archived chats retain their queued payload until reopened.
			const target = session.sessions.find((chat) => chat.id === item.sessionId)
			if ((item.sessionId && !target) || target?.locked || target?.archived_at || commandBusy) continue
			if (
				item.sessionId &&
				(preparingSendRef.current.has(item.sessionId) || startingSessions.has(item.sessionId))
			)
				continue
			queueWorkersRef.current.add(item.key)
			void dispatchQueuedMessage(item)
				.catch((error) => {
					item.error = errorMessage(error)
					updateOutbox()
				})
				.finally(() => {
					queueWorkersRef.current.delete(item.key)
					queueDrainRef.current()
				})
		}
	}

	async function dispatchQueuedMessage(item: QueuedMessage) {
		const uploads = await Promise.all(item.uploads.map((upload) => upload.promise))
		item.attachments.push(...uploads.flat())
		item.uploads = []
		if (queueDisposedRef.current) throw new Error("Chat closed before sending.")
		const parsed = parseSlashCommand(item.text)
		if (
			!item.sessionId &&
			item.attachments.length === 0 &&
			parsed &&
			["new", "sessions", "model", "clear", "compact", "help"].includes(parsed.name)
		) {
			await runSlashCommand(item.text, { preserveComposer: true })
			outboxRef.current = outboxRef.current.filter((queued) => queued !== item)
			updateOutbox()
			return
		}
		const targetSessionId = item.sessionId ?? (await ensureSession())
		item.sessionId = targetSessionId
		if (!queueAllowedRef.current(targetSessionId)) return
		if (item.persistedId !== undefined && !(await waitForSessionIdle(targetSessionId))) return
		const existing = runningSessionsRef.current.has(targetSessionId)
			? undefined
			: (messagesBySession[targetSessionId] ??
				(await loadSessionMessages(targetSessionId)).messages.map(messageFromRow))
		if (queueDisposedRef.current) throw new Error("Chat closed before sending.")
		if (!queueAllowedRef.current(targetSessionId)) return
		const options: SendChatMessageOptions = {
			preserveComposer: true,
			targetSessionId,
			attachmentOverride: item.attachments,
			agentId: item.agentId,
			persistedId: item.persistedId,
			onPersisted: (id) => {
				item.persistedId = id
			},
			existingOverride: existing?.filter((message) => message.id !== item.persistedId),
		}
		await new Promise<void>((resolve, reject) => {
			options.onAccepted = resolve
			const send = runningSessionsRef.current.has(targetSessionId)
				? sendSteerMessage(item.text, targetSessionId, options)
				: item.text.startsWith("/") && item.attachments.length === 0
					? runSlashCommand(item.text, options).then((handled) =>
							handled ? undefined : sendChatMessage(item.text, options),
						)
					: sendChatMessage(item.text, options)
			void send.then(resolve, reject)
		})
		outboxRef.current = outboxRef.current.filter((queued) => queued !== item)
		updateOutbox()
	}

	async function sendChatMessage(text: string, options: SendChatMessageOptions = {}) {
		const attachments = options.attachmentOverride ?? pendingAttachments
		if ((!options.preserveComposer && archivedMode) || (!text && attachments.length === 0)) return
		let targetSessionId = options.targetSessionId ?? ""
		let targetIsActive: boolean
		let targetWillBeActive: boolean
		let existingMessages: LocalChatMessage[]
		try {
			targetSessionId = options.targetSessionId ?? (await ensureSession())
			if (preparingSendRef.current.has(targetSessionId) || runningSessionsRef.current.has(targetSessionId)) {
				if (options.preserveComposer) throw new Error("Chat is busy. Retry this queued message.")
				return
			}
			preparingSendRef.current.add(targetSessionId)
			targetIsActive = activeIdRef.current === targetSessionId
			targetWillBeActive = targetIsActive || (options.targetSessionId === undefined && activeId === null)
			const localTranscript = messagesBySession[targetSessionId]
			existingMessages =
				options.existingOverride ??
				localTranscript ??
				(await loadSessionMessages(targetSessionId)).messages.map(messageFromRow)
		} catch (error) {
			if (targetSessionId) preparingSendRef.current.delete(targetSessionId)
			throw error
		}
		const generation = (runGenerationsRef.current.get(targetSessionId) ?? 0) + 1
		runGenerationsRef.current.set(targetSessionId, generation)
		const content = options.contentOverride ?? messageContentFromTextAndAttachments(text, attachments)
		const agentId = options.agentId ?? (targetIsActive ? (firstNonEmpty(activeSession?.agent_id) ?? null) : null)
		// Local de-dup key. crypto.randomUUID() is unavailable on Clara's plain-HTTP LAN deployment.
		const keySeed = `${Date.now()}-${Math.random().toString(36).slice(2)}`
		const userKey = `user-${keySeed}`
		const assistantKey = `assistant-${keySeed}`
		const userMessage: LocalChatMessage = { role: "user", content, clientKey: userKey }
		const assistantMessage: LocalChatMessage = {
			role: "assistant",
			content: textContent(""),
			clientKey: assistantKey,
		}
		markSessionTranscriptDirty(targetSessionId)
		setSessionStreamError(targetSessionId, "")

		if (targetWillBeActive && !options.preserveComposer) {
			setDraft("")
			setCommandPanel(null)
			setCommandStatus(null)
			setPendingAttachments([])
			setUploadError("")
			setEditingIndex(null)
		}
		setSessionMessages(targetSessionId, [...existingMessages, userMessage, assistantMessage])

		const controller = new AbortController()
		abortControllersRef.current.set(targetSessionId, controller)
		setSessionStarting(targetSessionId, true)
		setSessionRunning(targetSessionId, true)
		setSessionRunId(targetSessionId, null)
		preparingSendRef.current.delete(targetSessionId)
		let userPersisted = options.persistedId !== undefined
		let persistedUserId: number | null = options.persistedId ?? null
		let accepted = false

		try {
			const persistedUser =
				options.persistedId !== undefined
					? { id: options.persistedId }
					: await clara.sessions.appendMessage(targetSessionId, "user", content)
			userPersisted = true
			persistedUserId = persistedUser.id
			options.onPersisted?.(persistedUser.id)
			const persistedUserMessage = { ...userMessage, id: persistedUser.id }
			updateMessageByKey(targetSessionId, userKey, persistedUserMessage)

			const run = await clara.chat.start(
				{
					messages: [...existingMessages, persistedUserMessage],
					sessionId: targetSessionId,
					temperature,
					agentId,
					skillId: options.skillId,
				},
				controller.signal,
			)
			setSessionRunId(targetSessionId, run.runId)
			accepted = true
			options.onAccepted?.()
			if (runGenerationsRef.current.get(targetSessionId) === generation) {
				setSessionStarting(targetSessionId, false)
			}
			await consumeChatRun(targetSessionId, run, controller, {
				assistantId: run.assistantMessageId,
				clientKey: assistantKey,
				removeOnEmpty: true,
			})
		} catch (error) {
			if (!isAbortError(error)) {
				if (userPersisted) {
					const recovered = await reconnectChatStream(targetSessionId, null, -1, controller.signal, true)
					if (
						recovered?.assistantMessageId != null &&
						persistedUserId !== null &&
						recovered.assistantMessageId > persistedUserId
					) {
						options.onAccepted?.()
						setSessionStarting(targetSessionId, false)
						setSessionRunId(targetSessionId, recovered.runId)
						await consumeChatRun(
							targetSessionId,
							recovered,
							controller,
							prepareReconnectAssistant(targetSessionId, recovered),
						)
						return
					}
				}
				const message = error instanceof Error ? error.message : String(error)
				const targetStillVisible =
					activeIdRef.current === targetSessionId || (activeIdRef.current === null && targetWillBeActive)
				if (!userPersisted) {
					if (options.preserveComposer) {
						// The queue retains rejected payloads without overwriting newer typing.
					} else if (targetStillVisible) {
						// The server never accepted this message. Put its exact composer payload
						// back instead of letting reconciliation erase the only remaining copy.
						setDraft(text)
						setPendingAttachments(attachments)
					} else {
						failedDraftsRef.current.set(targetSessionId, { text, attachments })
					}
					setSessionMessages(targetSessionId, (current) =>
						current.filter((item) => item.clientKey !== userKey && item.clientKey !== assistantKey),
					)
					dirtyTranscriptsRef.current.delete(targetSessionId)
				}
				setSessionStreamError(targetSessionId, message)
				if (userPersisted)
					removeStreamTarget(targetSessionId, {
						assistantId: null,
						clientKey: assistantKey,
						removeOnEmpty: true,
					})
				notifications.show({ color: "red", title: "Chat failed", message })
				if (options.preserveComposer && !accepted) throw error
			}
		} finally {
			// Reconcile while the run guard is still active. Clearing running state
			// first lets the query-sync effect restore its stale pre-send snapshot and
			// visibly remove both the user row and streamed reasoning.
			await refreshSessionTranscript(targetSessionId)
			await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			// A newer run may already own this session (a steer that fell back to a
			// fresh send while this run was tearing down) — never clobber it.
			if (runGenerationsRef.current.get(targetSessionId) === generation) {
				preparingSendRef.current.delete(targetSessionId)
				setSessionStarting(targetSessionId, false)
				if (abortControllersRef.current.get(targetSessionId) === controller) {
					abortControllersRef.current.delete(targetSessionId)
				}
				setSessionRunning(targetSessionId, false)
				setSessionRunId(targetSessionId, null)
				updateQueuedSteerKeys(targetSessionId, () => new Set())
				updateQueuedSteerIds(targetSessionId, () => new Set())
			}
		}
	}

	async function sendSteerMessage(text: string, targetOverride?: string, options: SendChatMessageOptions = {}) {
		const attachments = options.attachmentOverride ?? pendingAttachments
		if ((!options.preserveComposer && archivedMode) || (!text && attachments.length === 0)) return
		const targetSessionId = targetOverride ?? activeIdRef.current
		if (!targetSessionId) return
		if (steerRequestRef.current.has(targetSessionId)) {
			if (options.preserveComposer) throw new Error("A send is pending. Retry this queued message.")
			return
		}
		const targetAgentId = options.agentId ?? firstNonEmpty(activeSession?.agent_id) ?? null
		const content = messageContentFromTextAndAttachments(text, attachments)
		// Local de-dup key. crypto.randomUUID() is unavailable on Clara's plain-HTTP LAN deployment.
		const keySeed = `${Date.now()}-${Math.random().toString(36).slice(2)}`
		const steerKey = `user-steer-${keySeed}`
		steerRequestRef.current.set(targetSessionId, steerKey)
		const steerMessage: LocalChatMessage = { role: "user", content, clientKey: steerKey }

		if (!options.preserveComposer) {
			setDraft("")
			setPendingAttachments([])
			setUploadError("")
			setEditingIndex(null)
		}
		setSessionMessages(targetSessionId, (current) => [...current, steerMessage])
		updateQueuedSteerKeys(targetSessionId, (current) => new Set(current).add(steerKey))

		try {
			const result = await clara.chat.steer(targetSessionId, content)
			options.onAccepted?.()
			updateMessageByKey(targetSessionId, steerKey, { ...steerMessage, id: result.messageId })
			updateQueuedSteerKeys(targetSessionId, (current) => {
				if (!current.has(steerKey)) return current
				const next = new Set(current)
				next.delete(steerKey)
				return next
			})
			updateQueuedSteerIds(targetSessionId, (current) => new Set(current).add(result.messageId))
		} catch (error) {
			if (isAbortError(error)) return
			updateQueuedSteerKeys(targetSessionId, (current) => {
				if (!current.has(steerKey)) return current
				const next = new Set(current)
				next.delete(steerKey)
				return next
			})
			if (error instanceof ClaraApiError && error.status === 404) {
				// The run ended before the steer was accepted: drop the optimistic row and
				// send the same content as a regular new turn in the original session. A
				// compaction also temporarily rejects steers while its replacement commits,
				// so wait for the owning run to reconcile before claiming its send slot.
				if (steerRequestRef.current.get(targetSessionId) === steerKey)
					steerRequestRef.current.delete(targetSessionId)
				if (!(await waitForSessionIdle(targetSessionId))) return
				const loaded = await loadSessionMessages(targetSessionId)
				await sendChatMessage(text, {
					...options,
					attachmentOverride: attachments,
					existingOverride: loaded.messages.map(messageFromRow),
					targetSessionId,
					agentId: targetAgentId,
				})
				return
			}
			// Any other failure means the steer was never accepted, so nothing was
			// persisted. Restore the draft and attachments and surface the error so
			// the user can retry instead of losing the message.
			setSessionMessages(targetSessionId, (current) =>
				current.filter((message) => message.clientKey !== steerKey),
			)
			if (options.preserveComposer) {
				throw error
			} else if (activeIdRef.current === targetSessionId) {
				setDraft(text)
				setPendingAttachments(attachments)
			} else {
				failedDraftsRef.current.set(targetSessionId, { text, attachments })
			}
			const message = errorMessage(error)
			setSessionStreamError(targetSessionId, message)
			notifications.show({ color: "red", title: "Steer failed", message })
		} finally {
			if (steerRequestRef.current.get(targetSessionId) === steerKey)
				steerRequestRef.current.delete(targetSessionId)
		}
	}

	async function runSlashCommand(text: string, options: SendChatMessageOptions = {}): Promise<boolean> {
		const parsed = parseSlashCommand(text)
		if (!parsed) return false
		const skill = enabledSkills.find((item) => item.id === parsed.name)
		if (skill) {
			if (parsed.args.length === 0) {
				setCommandStatus({ kind: "error", text: `Add a request after /${skill.id}.` })
				return true
			}
			setCommandStatus({ kind: "info", text: `Using skill: ${skill.name}` })
			await sendChatMessage(text, { ...options, skillId: skill.id })
			return true
		}

		setCommandBusy(true)
		try {
			switch (parsed.name) {
				case "new": {
					const created = await session.create()
					activeIdRef.current = created.id
					for (const item of outboxRef.current) item.sessionId ??= created.id
					if (!options.preserveComposer) setDraft("")
					setCommandStatus({ kind: "info", text: "New chat created." })
					return true
				}
				case "sessions":
					if (!options.preserveComposer) setDraft("")
					setCommandPanel("sessions")
					setCommandStatus(null)
					return true
				case "model":
					if (parsed.args.length === 0) {
						if (!options.preserveComposer) setDraft("")
						setCommandPanel("models")
						setCommandStatus(null)
						return true
					}
					await selectModel(parsed.args.join(" "))
					if (!options.preserveComposer) setDraft("")
					return true
				case "clear":
					await clearCurrentChat(options.targetSessionId)
					if (!options.preserveComposer) setDraft("")
					return true
				case "compact":
					await compactCurrentChat(options.targetSessionId)
					if (!options.preserveComposer) setDraft("")
					return true
				case "help":
					if (!options.preserveComposer) setDraft("")
					setCommandPanel("help")
					setCommandStatus(null)
					return true
				default:
					return false
			}
		} catch (error) {
			setCommandStatus({ kind: "error", text: errorMessage(error) })
			return true
		} finally {
			setCommandBusy(false)
		}
	}

	async function clearCurrentChat(targetId = activeId) {
		if (!targetId) return
		await clara.sessions.clearMessages(targetId)
		setSessionMessages(targetId, [])
		setReactions({})
		setEditingIndex(null)
		clearContextUsageForSession(targetId)
		setCommandStatus({ kind: "info", text: "Chat cleared." })
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(targetId) }),
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all }),
		])
	}

	async function compactCurrentChat(targetId = activeId) {
		if (!targetId) return
		if ((await loadSessionMessages(targetId)).messages.length === 0) {
			setCommandStatus({ kind: "info", text: "Nothing to compact." })
			return
		}
		setCommandStatus({ kind: "info", text: "Compacting chat..." })
		clearContextUsageForSession(targetId)
		await clara.sessions.compact(targetId)
		const loaded = await loadSessionMessages(targetId)
		setSessionMessages(targetId, loaded.messages.map(messageFromRow))
		queryClient.setQueryData(queryKeys.sessions.messages(targetId), loaded)
		setReactions(loaded.reactions)
		setEditingIndex(null)
		setContextUsageByRunSession((current) => {
			const next = { ...current }
			delete next[targetId]
			return next
		})
		setCommandStatus({ kind: "info", text: "Chat compacted." })
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(targetId) })
	}

	async function selectModel(model: string) {
		const next = modelMatch(model)
		if (!next) throw new Error(`Model not found: ${model}`)
		if (next !== defaultModel) await saveDefaultModel.mutateAsync(next)
		setCommandPanel(null)
		setCommandStatus({ kind: "info", text: `Model: ${next}` })
	}

	function modelMatch(model: string): string | null {
		const wanted = model.trim()
		if (!wanted) return null
		return (
			modelOptions.find((item) => item === wanted) ??
			modelOptions.find((item) => item.toLowerCase() === wanted.toLowerCase()) ??
			null
		)
	}

	function selectModelFromUi(model: string) {
		void selectModel(model).catch((error) => {
			const message = errorMessage(error)
			setCommandStatus({ kind: "error", text: message })
			notifications.show({ color: "red", title: "Model switch failed", message })
		})
	}

	function fillSlashCommand(item: SlashItem) {
		setCommandPanel(null)
		setCommandStatus(null)
		setDraft(item.kind === "skill" ? `/${item.skill.id} ` : item.name === "model" ? "/model " : `/${item.name}`)
	}

	function startEdit(index: number) {
		if (activeRunning) return
		const message = messages[index]
		if (message?.role !== "user") return
		setEditingIndex(index)
		setEditContent(displayText(normalizeContent(message.content)))
	}

	function cancelEdit() {
		setEditingIndex(null)
		setEditContent("")
	}

	async function truncateAt(index: number): Promise<LocalChatMessage[] | null> {
		if (!activeId) return null
		const truncated = messages.slice(0, index)
		await clara.sessions.replaceMessages(
			activeId,
			truncated.map((message) => ({ role: message.role, content: normalizeContent(message.content) })),
		)
		const loaded = await loadSessionMessages(activeId)
		const nextMessages = loaded.messages.map(messageFromRow)
		setSessionMessages(activeId, nextMessages)
		queryClient.setQueryData(queryKeys.sessions.messages(activeId), loaded)
		setReactions(loaded.reactions)
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(activeId) })
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
		return nextMessages
	}

	async function revertHere(index: number) {
		if (activeRunning) return
		await truncateAt(index)
		cancelEdit()
	}

	async function saveEdit() {
		if (editingIndex === null || activeRunning) return
		const original = messages[editingIndex]
		if (!original) return
		const text = editContent.trim()
		const originalContent = normalizeContent(original.content)
		const attachments = originalContent.parts.filter(
			(part): part is ChatAttachmentPart => part.type === "image" || part.type === "external_context",
		)
		if (!text && attachments.length === 0) return
		const truncated = await truncateAt(editingIndex)
		cancelEdit()
		if (truncated) {
			await sendChatMessage(text, {
				attachmentOverride: attachments,
				contentOverride: setTextPart(originalContent, text),
				existingOverride: truncated,
			})
		}
	}

	async function react(messageId: number, type: ReactionType) {
		const current = reactions[messageId]
		try {
			if (current === type) {
				await clara.messages.clearReaction(messageId)
				setReactions((state) => {
					const next = { ...state }
					delete next[messageId]
					return next
				})
			} else {
				await clara.messages.setReaction(messageId, type)
				setReactions((state) => ({ ...state, [messageId]: type }))
			}
		} catch (error) {
			notifications.show({ color: "red", title: "Reaction failed", message: errorMessage(error) })
		}
	}

	async function stopMessage() {
		if (!activeId || !runningSessionsRef.current.has(activeId)) return
		const controller = abortControllersRef.current.get(activeId)
		await clara.chat.stop(activeId, runIds[activeId] ?? null)
		// Let the owner of the stream reconcile the persisted transcript before it
		// releases the run guard. Clearing it here used to reopen the query-sync race.
		controller?.abort()
	}

	async function reconnectActiveRun(sessionId: string) {
		if (runningSessionsRef.current.has(sessionId) || reconnectSessionsRef.current.has(sessionId)) return
		const controller = new AbortController()
		let connected = false
		const generation = (runGenerationsRef.current.get(sessionId) ?? 0) + 1
		runGenerationsRef.current.set(sessionId, generation)
		reconnectSessionsRef.current.add(sessionId)
		abortControllersRef.current.set(sessionId, controller)
		try {
			const run = await clara.chat.reconnect(sessionId, controller.signal)
			if (!run || controller.signal.aborted) return
			connected = true
			markSessionTranscriptDirty(sessionId)
			const target = prepareReconnectAssistant(sessionId, run)
			setSessionRunning(sessionId, true)
			setSessionRunId(sessionId, run.runId)
			setSessionStreamError(sessionId, "")
			await consumeChatRun(sessionId, run, controller, target)
		} catch (error) {
			if (!isAbortError(error)) console.error("Chat reconnect failed:", error)
		} finally {
			if (connected) {
				await refreshSessionTranscript(sessionId)
				await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			}
			if (runGenerationsRef.current.get(sessionId) === generation) {
				if (abortControllersRef.current.get(sessionId) === controller)
					abortControllersRef.current.delete(sessionId)
				if (connected) {
					setSessionRunning(sessionId, false)
					setSessionRunId(sessionId, null)
				}
			}
			reconnectSessionsRef.current.delete(sessionId)
		}
	}

	function prepareReconnectAssistant(sessionId: string, run: ChatRunStream): StreamTarget {
		const clientKey = `reconnect-${run.runId ?? run.assistantMessageId ?? Date.now()}`
		// Anchor on the root row when the run has been steered: the stream replays every
		// text event from the start, so the client re-splits from the root and follows.
		const anchorId = run.originalAssistantMessageId ?? run.assistantMessageId
		let removeOnEmpty = true
		const anchorInHistory = anchorId !== null
		const currentInHistory = run.assistantMessageId !== null && anchorId !== run.assistantMessageId
		setSessionMessages(sessionId, (current) => {
			const anchorIndex = anchorInHistory ? current.findIndex((message) => message.id === anchorId) : -1
			if (anchorIndex >= 0) {
				removeOnEmpty = !hasMessageBody(current[anchorIndex])
				return current.map((message, index) =>
					index === anchorIndex ? { ...message, clientKey: message.clientKey ?? clientKey } : message,
				)
			}
			const currentIndex = currentInHistory
				? current.findIndex((message) => message.id === run.assistantMessageId)
				: -1
			if (currentIndex >= 0) {
				removeOnEmpty = !hasMessageBody(current[currentIndex])
				return current.map((message, index) =>
					index === currentIndex ? { ...message, clientKey: message.clientKey ?? clientKey } : message,
				)
			}
			return [
				...current,
				{ role: "assistant", id: run.assistantMessageId ?? undefined, clientKey, content: textContent("") },
			]
		})
		return { assistantId: anchorId, clientKey, removeOnEmpty }
	}

	async function consumeChatRun(
		sessionId: string,
		run: ChatRunStream,
		controller: AbortController,
		initialTarget: StreamTarget,
	) {
		// The target row changes when a steer splits the assistant message: visibleText
		// restarts relative to the split, so later updates must land on the fresh row.
		let target: StreamTarget = initialTarget
		let currentRun = run
		let lastEventIndex = -1
		let visibleText = ""
		let streamedContent = textContent("")
		let result: Awaited<ReturnType<typeof clara.chat.readStream>>
		let reconnectDelay = 250
		for (;;) {
			try {
				result = await clara.chat.readStream(currentRun.body, {
					initialVisibleText: visibleText,
					initialContent: streamedContent,
					afterEventIndex: lastEventIndex,
					// Navigation only changes what is rendered. It must not stop consuming or
					// persisting a run that belongs to another session.
					isActive: () => !controller.signal.aborted,
					onEventIndex: (eventIndex) => {
						lastEventIndex = Math.max(lastEventIndex, eventIndex)
					},
					onVisibleText: (nextVisibleText) => {
						visibleText = nextVisibleText
					},
					onContent: (content) => {
						streamedContent = content
						updateStreamTarget(sessionId, target, content)
					},
					onContextUsage: (usage) => rememberContextUsage(sessionId, usage),
					onNotice: (text) => {
						if (activeIdRef.current === sessionId) setCommandStatus({ kind: "info", text })
					},
					onSteer: (steer) => {
						visibleText = ""
						streamedContent = textContent("")
						updateQueuedSteerIds(sessionId, (current) => {
							if (!steer.deliveredIds.some((id) => current.has(id))) return current
							const next = new Set(current)
							for (const id of steer.deliveredIds) next.delete(id)
							return next
						})
						applyAssistantSplit(sessionId, steer.assistantMessageId, target, steer.deliveredIds)
						target = {
							assistantId: steer.assistantMessageId,
							clientKey: `steer-${steer.assistantMessageId}`,
							removeOnEmpty: true,
						}
					},
				})
				break
			} catch (error) {
				if (controller.signal.aborted || isAbortError(error)) return
				await waitForChatReconnect(reconnectDelay, controller.signal)
				reconnectDelay = Math.min(5_000, reconnectDelay * 2)
				const resumed = await reconnectChatStream(
					sessionId,
					currentRun.runId,
					lastEventIndex,
					controller.signal,
				)
				if (!resumed) {
					await refreshSessionTranscript(sessionId)
					return
				}
				currentRun = resumed
			}
		}
		if (controller.signal.aborted) return

		if (result.type === "compact") {
			await refreshCompactedSession(sessionId)
			notifyBrowser("Clara compacted", "Context was compacted.")
		} else if (result.type === "error") {
			if (activeIdRef.current === sessionId) {
				setSessionStreamError(sessionId, result.error)
				notifications.show({ color: "red", title: "Chat failed", message: result.error })
				notifyBrowser("Clara failed", result.error)
			}
			if (target.removeOnEmpty && !messageHasContent(streamedContent)) removeStreamTarget(sessionId, target)
		} else if (result.type === "empty") {
			if (target.removeOnEmpty) removeStreamTarget(sessionId, target)
		} else if (target.removeOnEmpty && !messageHasContent(streamedContent) && !result.text.trim()) {
			removeStreamTarget(sessionId, target)
		} else {
			updateStreamTarget(
				sessionId,
				target,
				messageHasContent(streamedContent) ? streamedContent : textContent(result.text),
			)
			if (activeIdRef.current === sessionId) {
				notifyBrowser("Clara finished", result.text.trim().slice(0, 120) || "Reply completed.")
			}
		}
	}

	async function reconnectChatStream(
		sessionId: string,
		runId: string | null,
		afterEventIndex: number,
		signal: AbortSignal,
		allowRecent = false,
	): Promise<ChatRunStream | null> {
		for (;;) {
			if (signal.aborted) return null
			try {
				return await clara.chat.reconnect(sessionId, signal, {
					runId,
					afterEventIndex: afterEventIndex >= 0 ? afterEventIndex : undefined,
					allowRecent,
				})
			} catch (error) {
				if (signal.aborted || isAbortError(error)) return null
				await waitForChatReconnect(1_000, signal)
			}
		}
	}

	function waitForChatReconnect(delayMs: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (signal.aborted) return resolve()
			const timer = window.setTimeout(done, delayMs)
			function done() {
				window.clearTimeout(timer)
				signal.removeEventListener("abort", done)
				resolve()
			}
			signal.addEventListener("abort", done, { once: true })
		})
	}

	function applyAssistantSplit(
		sessionId: string,
		newAssistantId: number,
		previousTarget: StreamTarget,
		deliveredIds: number[],
	) {
		setSessionMessages(sessionId, (current) =>
			steerSplitRows(current, {
				previousAssistantId: previousTarget.assistantId,
				previousClientKey: previousTarget.clientKey,
				newAssistantId,
				deliveredIds,
			}),
		)
	}

	function updateMessageByKey(sessionId: string, key: string, next: LocalChatMessage) {
		setSessionMessages(sessionId, (current) =>
			current.map((message) => (message.clientKey === key ? next : message)),
		)
	}

	function updateStreamTarget(sessionId: string, target: StreamTarget, content: MessageContent) {
		setSessionMessages(sessionId, (current) =>
			current.map((message) => {
				if (target.assistantId !== null && message.id === target.assistantId) {
					return { ...message, content }
				}
				if (message.clientKey === target.clientKey) {
					return { ...message, id: target.assistantId ?? message.id, content }
				}
				return message
			}),
		)
	}

	function removeStreamTarget(sessionId: string, target: StreamTarget) {
		setSessionMessages(sessionId, (current) =>
			current.filter((message) => {
				if (target.assistantId !== null && message.id === target.assistantId) return false
				return message.clientKey !== target.clientKey
			}),
		)
	}

	async function refreshCompactedSession(sessionId: string) {
		const loaded = await loadSessionMessages(sessionId)
		queryClient.setQueryData(queryKeys.sessions.messages(sessionId), loaded)
		setSessionMessages(sessionId, loaded.messages.map(messageFromRow))
		if (activeIdRef.current === sessionId) {
			setReactions(loaded.reactions)
			setEditingIndex(null)
			clearContextUsageForSession(sessionId)
		}
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
	}

	function notifyBrowser(title: string, body: string) {
		if (document.visibilityState === "visible") return
		if (typeof Notification === "undefined" || Notification.permission !== "granted") return
		new Notification(title, { body })
	}

	function rememberContextUsage(sessionId: string, usage: ChatContextUsage) {
		setContextUsageByRunSession((current) => ({ ...current, [sessionId]: usage }))
		setContextUsageBySession((current) => {
			const next = { ...current, [sessionId]: usage.totalTokens }
			saveContextUsageCache(next)
			return next
		})
	}

	function clearContextUsageForSession(sessionId: string) {
		setContextUsageByRunSession((current) => {
			const next = { ...current }
			delete next[sessionId]
			return next
		})
		setContextUsageBySession((current) => {
			const next = { ...current }
			delete next[sessionId]
			saveContextUsageCache(next)
			return next
		})
	}

	function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (event.key === "Escape" && (commandPanel || slashSuggestions.length > 0 || commandStatus)) {
			event.preventDefault()
			setCommandPanel(null)
			setCommandStatus(null)
			if (draft.trimStart().startsWith("/")) setDraft("")
			return
		}
		if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
		event.preventDefault()
		void sendMessage()
	}

	function openRename() {
		setRenameTarget(activeSession)
		setShowRename(true)
	}

	function placeholder(): string {
		if (archivedMode) return "Unarchive this chat to continue"
		if (activeSession?.locked) return "Unlock this chat to continue"
		if (activeStarting) return "Write another message — it will be queued"
		if (activeRunning) return "Steer Clara — delivered at her next step"
		return "Ask Clara"
	}

	return (
		<div className="chat-screen">
			<MessageList
				messages={messages}
				contextSummaries={messagesQuery.data?.contextSummaries ?? []}
				reactions={reactions}
				isRunning={activeRunning}
				isLoading={messagesQuery.isLoading}
				streamError={streamError}
				queuedSteerKeys={queuedSteerKeys}
				queuedSteerIds={queuedSteerIds}
				editingIndex={editingIndex}
				editContent={editContent}
				viewportRef={bindChatViewport}
				onEditContentChange={setEditContent}
				onStartEdit={startEdit}
				onSaveEdit={() => void saveEdit()}
				onRevert={(index) => void revertHere(index)}
				onCancelEdit={cancelEdit}
				onReact={(id, type) => void react(id, type)}
			/>

			<div className="composer-area">
				{commandPanel || slashSuggestions.length > 0 ? (
					commandPanel ? (
						<SlashPanel
							mode={commandPanel}
							items={slashItems}
							sessions={session.sessions}
							activeSessionId={activeId}
							models={modelOptions}
							defaultModel={defaultModel}
							onClose={() => setCommandPanel(null)}
							onFill={fillSlashCommand}
							onSelectSession={session.selectSession}
							onSelectModel={selectModelFromUi}
						/>
					) : (
						<SlashSuggestions items={slashSuggestions} onFill={fillSlashCommand} />
					)
				) : null}

				{commandStatus || commandBusy ? (
					<Text size="sm" tone={commandStatus?.kind === "error" ? "danger" : "dimmed"}>
						{commandBusy ? "Working..." : commandStatus?.text}
					</Text>
				) : null}

				<div className="composer-outbox" aria-label="Queued sends">
					{outbox
						.filter((item) => item.sessionId === activeId || (!item.sessionId && !activeId))
						.map((item) => (
							<div key={item.key} className="composer-queued-message" role="status">
								<Text size="sm" tone={item.error ? "danger" : "dimmed"}>
									{item.error ? `Send failed: ${item.error}` : "Queued"}: {item.text || "Attachments"}
								</Text>
								{item.error && (
									<button
										type="button"
										onClick={() => {
											delete item.error
											for (const upload of item.uploads) {
												upload.promise = Promise.all(
													upload.files.map((file) => clara.attachments.upload(file)),
												)
												void upload.promise.catch(() => {
													/* Retry errors are shown by the queue worker. */
												})
											}
											updateOutbox()
											queueDrainRef.current()
										}}
									>
										Retry
									</button>
								)}
							</div>
						))}
				</div>

				<Composer
					voiceStatus={voiceStatus}
					voicePaused={voicePaused}
					onVoiceToggle={toggleVoicePaused}
					draft={draft}
					onDraftChange={setDraft}
					onKeyDown={handleKeyDown}
					onSubmit={() => void sendMessage()}
					placeholder={placeholder()}
					canSend={
						Boolean(draft.trim()) || pendingAttachments.length > 0 || pendingUploadsRef.current.length > 0
					}
					isRunning={activeRunning && !activeStarting}
					onStop={() => void stopMessage()}
					uploading={uploadCount > 0}
					onUpload={uploadFiles}
					pendingAttachments={pendingAttachments}
					uploadError={uploadError}
					onRemoveAttachment={(index) =>
						setPendingAttachments((current) => current.filter((_, i) => i !== index))
					}
				/>
			</div>

			<ChatSettingsSheet
				ttsEnabled={activeSession?.tts_enabled ?? false}
				listeningMode={activeSession?.listening_mode ?? "disabled"}
				voiceDisabled={!activeId || archivedMode || Boolean(activeSession?.locked) || session.isMutating}
				onTtsChange={(tts_enabled) => {
					if (activeId) void session.setVoice(activeId, { tts_enabled }).catch(() => undefined)
				}}
				onListeningChange={(listening_mode) => {
					if (activeId) void session.setVoice(activeId, { listening_mode }).catch(() => undefined)
				}}
				opened={settingsOpen}
				onClose={() => setSettingsOpen(false)}
				temperature={temperature}
				onTemperatureChange={setTemperature}
				temperatureDisabled={chatInputDisabled}
				contextDetail={contextDetail}
				models={modelOptions}
				defaultModel={defaultModel}
				onSelectModel={selectModelFromUi}
			/>

			<RenameSessionModal
				key={renameTarget?.id ?? "rename-none"}
				session={showRename ? renameTarget : null}
				busy={session.isMutating}
				onClose={() => setShowRename(false)}
				onSubmit={(name) => {
					if (renameTarget) void session.rename(renameTarget.id, name).then(() => setShowRename(false))
				}}
			/>
			<DeleteSessionModal
				session={showDelete ? activeSession : null}
				busy={session.isMutating}
				onClose={() => setShowDelete(false)}
				onConfirm={() => {
					if (activeSession) void session.remove(activeSession.id).then(() => setShowDelete(false))
				}}
			/>
			<PrivacySessionModal
				key={`${privacyMode}:${showPrivacy ? privacyTarget?.id : "none"}`}
				session={showPrivacy ? privacyTarget : null}
				mode={privacyMode}
				busy={session.isMutating}
				onClose={() => setShowPrivacy(false)}
				onSubmit={async (password) => {
					if (!privacyTarget) return
					if (privacyMode === "protect") await session.markPrivate(privacyTarget.id, password)
					else await session.unlock(privacyTarget.id, password)
				}}
			/>
		</div>
	)
}

async function loadSessionMessages(sessionId: string): Promise<{
	messages: Message[]
	reactions: Record<number, ReactionType>
	contextSummaries: ActiveContextSummary[]
}> {
	const [messages, reactions, contextSummaries] = await Promise.all([
		clara.sessions.messages(sessionId),
		clara.sessions.reactions(sessionId),
		clara.sessions.contextSummaries(sessionId),
	])
	return { messages, reactions, contextSummaries }
}

function readStoredTemperature(): number {
	if (typeof window === "undefined") return DEFAULT_TEMPERATURE
	// An unset key reads back as null; Number(null) is 0, which would silently pin temperature to 0.
	const raw = window.localStorage.getItem(TEMPERATURE_KEY)
	if (raw === null || raw.trim() === "") return DEFAULT_TEMPERATURE
	const stored = Number(raw)
	return Number.isFinite(stored) && stored >= 0 && stored <= 2 ? stored : DEFAULT_TEMPERATURE
}

export function isChatViewportNearBottom(
	viewport: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
	threshold = 48,
): boolean {
	return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= threshold
}

function loadContextUsageCache(): Record<string, number> {
	if (typeof window === "undefined") return {}
	try {
		const parsed = JSON.parse(window.localStorage.getItem(CONTEXT_USAGE_KEY) ?? "{}") as Record<string, unknown>
		return Object.fromEntries(
			Object.entries(parsed).filter(
				(entry): entry is [string, number] =>
					typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0,
			),
		)
	} catch {
		return {}
	}
}

function saveContextUsageCache(cache: Record<string, number>) {
	if (typeof window === "undefined") return
	window.localStorage.setItem(CONTEXT_USAGE_KEY, JSON.stringify(cache))
}

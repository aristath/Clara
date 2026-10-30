import { live } from "@/live-client"
import {
	ClaraApiError,
	CHAT_STREAM_IDLE_TIMEOUT_MS,
	deviceSettingsFromSettings,
	displayText,
	errorMessage,
	firstNonEmpty,
	isAbortError,
	messageContentFromTextAndAttachments,
	messageHasContent,
	normalizeContent,
	parseSlashCommand,
	chatReasoningOptions,
	resolveChatReasoningEffort,
	resolveChatBrain,
	SLASH_COMMANDS,
	setTextPart,
	textContent,
	type ChatContextUsage,
	type ChatAttachmentPart,
	type AssistantTextEdit,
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
import { Spinner, Text } from "@/ui"
import { ChatActions } from "./ChatActions"
import { useVoiceStatus } from "./use-voice-status"
import { ChatSettingsSheet } from "./ChatSettingsSheet"
import { ChatContextInspector } from "./ChatContextInspector"
import { Composer } from "./composer/Composer"
import { SlashPanel } from "./composer/SlashPanel"
import { SlashSuggestions } from "./composer/SlashSuggestions"
import type { CommandPanelMode, SlashItem } from "./composer/slash-types"
import { MessageList } from "./messages/MessageList"
import { hasMessageBody, messageFromRow, mergeStreamContent, mergeTranscript, steerSplitRows } from "./message-utils"
import { useChatActivity } from "./use-chat-activity"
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
const NEW_CHAT_KEY = "pending-new-chat"
const EMPTY_STEER_KEYS = new Set<string>()
const EMPTY_STEER_IDS = new Set<number>()

interface SessionTranscript {
	messages: Message[]
	reactions: Record<number, ReactionType>
	baseline?: LocalChatMessage[]
	generation?: number
}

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
	interpretCommand: boolean
	key: string
	sessionId: string | null
	text: string
	attachments: ChatAttachmentPart[]
	uploads: PendingUpload[]
	agentId: string | null
	/** Edited structured content is retained through send retries. */
	content?: MessageContent
	error?: string
}

interface SendChatMessageOptions {
	preserveComposer?: boolean
	targetSessionId?: string
}

export function ChatScreen() {
	const queryClient = useQueryClient()
	const setHeaderActions = useSetHeaderActions()
	const session = useSessions()
	const activeId = session.activeId
	const activeSession = session.activeSession
	const voiceSessionId = activeSession?.locked || activeSession?.archived_at ? null : (activeSession?.id ?? null)
	const { clientId: voiceClientId, paused: voicePaused, togglePaused: toggleVoicePaused } = session.voiceFocus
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
	const messagesBySessionRef = useRef<Record<string, LocalChatMessage[]>>({})
	const liveMessageIdsRef = useRef(new Map<string, Set<number>>())
	const deliveredSteerIdsRef = useRef(new Map<string, Set<number>>())
	const steerRequestKeysRef = useRef(new Set<string>())
	const [activeAssistantIds, setActiveAssistantIds] = useState<Record<string, number | null>>({})
	const [reactions, setReactions] = useState<Record<number, ReactionType>>({})
	const [editingMessageId, setEditingMessageId] = useState<number | null>(null)
	const [historyEditSessionId, setHistoryEditSessionId] = useState<string | null>(null)
	const historyEditRef = useRef(false)
	const [editContent, setEditContent] = useState("")
	const [temperature, setTemperature] = useState(() => readStoredTemperature())
	const [runningSessions, setRunningSessions] = useState<Set<string>>(() => new Set())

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
	const [contextSessionId, setContextSessionId] = useState<string | null>(null)
	if (contextSessionId !== null && contextSessionId !== activeId) setContextSessionId(null)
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
	const transcriptGenerationsRef = useRef(new Map<string, number>())
	const appliedSnapshotsRef = useRef(new Map<string, SessionTranscript>())
	const transcriptRefreshesRef = useRef(new Map<string, { pending: boolean; promise: Promise<void> }>())
	const outboxRef = useRef<QueuedMessage[]>([])
	const [outbox, setOutbox] = useState<QueuedMessage[]>([])
	const queueWorkersRef = useRef(new Set<string>())
	const pendingUploadsRef = useRef<PendingUpload[]>([])
	const [uploadCount, setUploadCount] = useState(0)
	const queueDisposedRef = useRef(false)
	const queueDrainRef = useRef<() => void>(() => {
		/* Installed by the queue lifecycle effect. */
	})
	const activity = useChatActivity((sessionId) => {
		if (sessionId === activeIdRef.current && !session.activeSession?.locked) {
			void refreshSessionTranscript(sessionId)
			void reconnectActiveRun(sessionId)
		}
	})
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
	useEffect(() => {
		if (!activeId || activeSession?.locked || activeSession?.history_error) return
		const abort = new AbortController()
		void clara.sessions.queueCompaction(activeId, abort.signal).catch(() => {
			// Preparation is opportunistic; opening a chat must still work if this request fails.
		})
		return () => abort.abort()
	}, [activeId, activeSession?.locked, activeSession?.history_error])
	const serverQueueQuery = useQuery({
		queryKey: ["chat-message-queue", activeId],
		queryFn: () => clara.chat.queue(activeId!),
		enabled: Boolean(
			activeId && !activeSession?.locked && !activeSession?.history_error && historyEditSessionId !== activeId,
		),
		refetchInterval: 1000,
	})
	const queuedRun = !activeSession?.locked
		? serverQueueQuery.data?.run !== undefined
			? serverQueueQuery.data.run
				? { runId: serverQueueQuery.data.run.id, phase: serverQueueQuery.data.run.phase }
				: undefined
			: serverQueueQuery.data?.messages.find((item) => item.status === "running")
		: undefined
	const activeRunning = Boolean(activeId && (runningSessions.has(activeId) || queuedRun))
	const isRunning = activeRunning
	const streamAssistantId = activeId ? (activeAssistantIds[activeId] ?? null) : null
	const queueDiscoveryKey = JSON.stringify({
		history: serverQueueQuery.data?.historyRevision,
		run: serverQueueQuery.data?.run?.id ?? null,
		assistant: serverQueueQuery.data?.run?.assistantMessageId ?? null,
		messages: serverQueueQuery.data?.messages.map((row) => [row.id, row.status, row.runId]),
		steers: serverQueueQuery.data?.pendingSteerIds,
	})
	const reportedRun = serverQueueQuery.data?.run
	const displayAssistantId =
		reportedRun && streamAssistantId !== null && reportedRun.id === (activeId ? runIds[activeId] : null)
			? Math.max(streamAssistantId, reportedRun.assistantMessageId)
			: streamAssistantId
	const streamError = activeId ? (streamErrors[activeId] ?? "") : ""
	const contextUsage = activeId ? (contextUsageByRunSession[activeId] ?? null) : null
	const queuedSteerKeys = queuedSteerKeysBySession[activeId ?? NEW_CHAT_KEY] ?? EMPTY_STEER_KEYS
	const queuedSteerIds = activeId ? (queuedSteerIdsBySession[activeId] ?? EMPTY_STEER_IDS) : EMPTY_STEER_IDS
	const sendingKeys = useMemo(
		() =>
			new Set(
				outbox
					.filter((item) => (item.sessionId ?? NEW_CHAT_KEY) === (activeId ?? NEW_CHAT_KEY))
					.map((item) => item.key),
			),
		[outbox, activeId],
	)
	const messages = useMemo(
		() =>
			!activeSession?.locked && !activeSession?.history_error
				? (messagesBySession[activeId ?? NEW_CHAT_KEY] ?? [])
				: [],
		[activeId, activeSession?.locked, activeSession?.history_error, messagesBySession],
	)

	const hasPendingJobs = useMemo(() => messages.some((message) => hasPendingToolJob(message.content)), [messages])
	const selectedEditIndex =
		editingMessageId === null ? -1 : messages.findIndex((message) => message.id === editingMessageId)
	const editingIndex = selectedEditIndex >= 0 ? selectedEditIndex : null
	const historyEditBusy = activeId !== null && historyEditSessionId === activeId
	const lastResponse = messages.at(-1)
	const newThoughtDisabled =
		!activeSession ||
		archivedMode ||
		Boolean(activeSession.locked) ||
		activeRunning ||
		historyEditBusy ||
		session.isMutating ||
		lastResponse?.role !== "assistant" ||
		lastResponse.id === undefined

	const settingsQuery = useQuery({ queryKey: queryKeys.settings, queryFn: () => clara.settings.get() })
	const healthQuery = useQuery({ queryKey: queryKeys.health, queryFn: () => clara.health.get() })
	const skillsQuery = useQuery({ queryKey: queryKeys.skills, queryFn: () => clara.skills.list(), staleTime: 60_000 })

	useEffect(() => {
		if (!activeId || activeSession?.locked || activeSession?.history_error) return
		void reconnectActiveRun(activeId)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- changes to server-owned work discover runs; idle queue heartbeats do not reload history
	}, [activeId, activeSession?.locked, activeSession?.history_error, queueDiscoveryKey])

	useEffect(() => {
		const unsubscribe = live.subscribeReset(() => {
			const id = activeIdRef.current
			if (id) {
				void refreshSessionTranscript(id)
				void reconnectActiveRun(id)
			}
		})
		return unsubscribe
		// eslint-disable-next-line react-hooks/exhaustive-deps -- current transcript and run ownership are read from refs
	}, [])

	const messagesQuery = useQuery({
		queryKey: queryKeys.sessions.messages(activeId),
		queryFn: () => (activeId ? fetchSessionTranscript(activeId) : Promise.resolve({ messages: [], reactions: {} })),
		enabled: Boolean(activeId && !activeSession?.locked && !activeSession?.history_error),
		structuralSharing: false,
		staleTime: isRunning ? Infinity : 0,
		refetchInterval: hasPendingJobs ? 5000 : false,
	})

	const recallPreparation = useQuery({
		queryKey: ["chat-recall-preparation", activeId],
		queryFn: ({ signal }) => clara.sessions.prepareRecall(activeId!, signal),
		enabled: Boolean(
			activeId &&
			messagesQuery.isSuccess &&
			!activeSession?.locked &&
			!activeSession?.history_error &&
			!activeRunning,
		),
		retry: false,
		refetchOnWindowFocus: false,
	})

	useEffect(() => {
		if (!activeId || activeSession?.locked || !serverQueueQuery.data) return
		for (const item of serverQueueQuery.data.messages) {
			acknowledgeSentMessage(activeId, item.requestId, item.content, item.messageId)
			setSendQueued(activeId, item.requestId, item.status === "queued")
		}
		if (serverQueueQuery.data.pendingSteerIds) {
			const pending = new Set(
				serverQueueQuery.data.pendingSteerIds.filter(
					(id) => !deliveredSteerIdsRef.current.get(activeId)?.has(id),
				),
			)
			updateQueuedSteerIds(activeId, () => pending)
			for (const row of messagesBySessionRef.current[activeId] ?? [])
				if (row.id !== undefined && row.clientKey && steerRequestKeysRef.current.has(row.clientKey))
					setSendQueued(activeId, row.clientKey, pending.has(row.id))
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- queue receipts reconcile optimistic rows by request id
	}, [activeId, activeSession?.locked, serverQueueQuery.data])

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
	const chatInputDisabled =
		archivedMode ||
		activeSession?.locked === true ||
		activeSession?.history_error != null ||
		commandBusy ||
		historyEditBusy

	useLayoutEffect(() => {
		draftRef.current = draft
		attachmentsRef.current = pendingAttachments
	}, [draft, pendingAttachments])

	useEffect(() => {
		queueDrainRef.current = drainQueue
		queueDrainRef.current()
	})

	useEffect(() => {
		activeIdRef.current = activeId
	}, [activeId])

	useEffect(() => {
		window.localStorage.setItem(TEMPERATURE_KEY, String(temperature))
	}, [temperature])

	// Merge fetched history with the session's live transcript. Queue polling owns
	// reconnection, so applying a snapshot cannot start another refresh/reconnect cycle.
	/* eslint-disable react-hooks/set-state-in-effect -- reconcile asynchronous snapshots with local messages */
	useEffect(() => {
		if (!activeId) {
			setReactions({})
			setEditingMessageId(null)
			return
		}
		if (activeSession?.locked) {
			setReactions({})
			setEditingMessageId(null)
			return
		}

		if (!messagesQuery.data) {
			// Switched to a not-yet-loaded session: clear so the previous chat never lingers.
			setReactions({})
			setEditingMessageId(null)
			return
		}
		applySessionTranscript(activeId, messagesQuery.data)
		if (
			activeRunning ||
			(editingMessageId !== null && !messagesQuery.data.messages.some((row) => row.id === editingMessageId))
		)
			setEditingMessageId(null)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- queue polling owns reconnection; snapshots only reconcile history
	}, [activeId, activeSession?.locked, archivedMode, messagesQuery.data, activeRunning, editingMessageId])
	/* eslint-enable react-hooks/set-state-in-effect */

	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState !== "visible") return
			const sessionId = activeIdRef.current
			if (!sessionId) return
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
		queueDisposedRef.current = false
		return () => {
			queueDisposedRef.current = true
			for (const controller of controllers.values()) controller.abort()
			controllers.clear()
		}
	}, [])

	const reasoning = useMemo(() => chatReasoningOptions(settingsQuery.data), [settingsQuery.data])
	const chatBrain = resolveChatBrain(activeSession?.chat_brain)
	const reasoningEffort = resolveChatReasoningEffort(settingsQuery.data ?? {}, activeSession?.reasoning_effort)

	// Render the chat's actions into the shared top bar instead of a separate row.
	// Handlers are intentionally omitted from deps: they're recreated each render but
	// stay valid, and including them would loop (the registration re-renders this tree).
	useEffect(() => {
		setHeaderActions(
			<ChatActions
				chatBrain={chatBrain}
				chatBrainDisabled={
					!activeSession ||
					archivedMode ||
					!!activeSession.locked ||
					!!activeSession.history_error ||
					isRunning ||
					historyEditBusy ||
					session.isMutating
				}
				onChatBrainToggle={() => {
					if (activeSession)
						void session
							.setChatBrain(activeSession.id, chatBrain === "subconscious" ? "normal" : "subconscious")
							.catch(() => undefined)
				}}
				reasoningLevels={reasoning.levels}
				reasoningEffort={reasoningEffort}
				reasoningDisabled={
					!activeSession ||
					archivedMode ||
					Boolean(activeSession.locked) ||
					session.isMutating ||
					settingsQuery.isLoading
				}
				onReasoningChange={(effort) => {
					if (activeSession) void session.setReasoningEffort(activeSession.id, effort).catch(() => undefined)
				}}
				advancedToolsEnabled={activeSession?.advanced_tools_enabled ?? false}
				advancedToolsDisabled={
					!activeSession || archivedMode || Boolean(activeSession.locked) || session.isMutating
				}
				onAdvancedToolsToggle={() => {
					if (activeSession)
						void session
							.setAdvancedTools(activeSession.id, !activeSession.advanced_tools_enabled)
							.catch(() => undefined)
				}}
				listening={Boolean(session.voiceFocus.sessionId === activeSession?.id)}
				listeningDisabled={
					!activeSession || archivedMode || Boolean(activeSession.locked) || session.isMutating
				}
				onListeningToggle={() => {
					if (!activeSession) return
					const enabled = session.voiceFocus.sessionId === activeSession.id
					const previousMode = session.sessions.find(
						(item) => item.listening_mode && item.listening_mode !== "disabled",
					)?.listening_mode
					void session
						.setVoice(activeSession.id, {
							listening_mode: enabled ? "disabled" : previousMode === "wake" ? "wake" : "always-on",
						})
						.catch(() => undefined)
				}}
				hasActiveSession={Boolean(activeSession)}
				archived={archivedMode}
				disabled={isRunning || historyEditBusy || session.isMutating}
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
				onOpenSettings={() => setSettingsOpen(true)}
				onInspectContext={() => setContextSessionId(activeId)}
				onArchiveToggle={() => activeSession && void session.setArchived(activeSession.id, !archivedMode)}
				onDelete={() => setShowDelete(true)}
			/>,
		)
		return () => setHeaderActions(null)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- handlers omitted on purpose; see note above
	}, [
		setHeaderActions,
		reasoning,
		reasoningEffort,
		chatBrain,
		settingsQuery.isLoading,
		activeSession,
		activeId,
		archivedMode,
		isRunning,
		historyEditBusy,
		session.isMutating,
		session.sessions,
		session.voiceFocus.sessionId,
		messages.length,
	])

	const defaultModel = settingsQuery.data?.defaultModel ?? ""
	const modelOptions = useMemo(() => {
		const models = healthQuery.data?.llm?.models ?? []
		return [...new Set([defaultModel, ...models].filter(Boolean))]
	}, [defaultModel, healthQuery.data?.llm?.models])
	const configuredContextSize = settingsQuery.data?.contextSize
	const effectiveModel =
		chatBrain === "subconscious" ? (settingsQuery.data?.innerVoiceModel ?? "subconcious") : defaultModel
	const modelContexts = healthQuery.data?.llm?.modelContexts
	const modelContextWindow = useMemo(() => {
		const configured = configuredContextSize && configuredContextSize > 0 ? configuredContextSize : null
		const discovered = effectiveModel ? (modelContexts?.[effectiveModel] ?? null) : null
		if (configured && discovered) return Math.min(configured, discovered)
		return configured ?? discovered
	}, [effectiveModel, modelContexts, configuredContextSize])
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
		const previous = messagesBySessionRef.current[sessionId] ?? []
		const value = typeof next === "function" ? next(previous) : next
		if (value === previous) return
		messagesBySessionRef.current = { ...messagesBySessionRef.current, [sessionId]: value }
		setMessagesBySession(messagesBySessionRef.current)
	}

	function setSendQueued(sessionId: string, key: string, queued: boolean) {
		setQueuedSteerKeysBySession((current) => {
			const previous = current[sessionId] ?? new Set<string>()
			if (previous.has(key) === queued) return current
			const next = new Set(previous)
			if (queued) next.add(key)
			else next.delete(key)
			return { ...current, [sessionId]: next }
		})
	}

	function acknowledgeSentMessage(sessionId: string, key: string, content: MessageContent, id: number | null = null) {
		setSessionMessages(sessionId, (current) => {
			const existing = current.find((row) => row.clientKey === key || (id !== null && row.id === id))
			if (
				existing?.clientKey === key &&
				(id === null || existing.id === id) &&
				JSON.stringify(existing.content) === JSON.stringify(content)
			)
				return current
			const row: LocalChatMessage = {
				...existing,
				clientKey: key,
				role: "user",
				content,
				...(id === null ? {} : { id }),
			}
			return [...current.filter((item) => item !== existing && (id === null || item.id !== id)), row].sort(
				(a, b) => (a.id ?? Infinity) - (b.id ?? Infinity),
			)
		})
	}

	async function fetchSessionTranscript(sessionId: string): Promise<SessionTranscript> {
		const baseline = messagesBySessionRef.current[sessionId] ?? []
		const generation = transcriptGenerationsRef.current.get(sessionId) ?? 0
		return { ...(await loadSessionMessages(sessionId)), baseline, generation }
	}

	function applySessionTranscript(sessionId: string, loaded: SessionTranscript) {
		if (
			loaded.generation !== undefined &&
			loaded.generation !== (transcriptGenerationsRef.current.get(sessionId) ?? 0)
		)
			return
		if (appliedSnapshotsRef.current.get(sessionId) === loaded) return
		appliedSnapshotsRef.current.set(sessionId, loaded)
		for (const row of loaded.messages) {
			if (
				row.request_id &&
				(!steerRequestKeysRef.current.has(row.request_id) ||
					deliveredSteerIdsRef.current.get(sessionId)?.has(row.id))
			)
				setSendQueued(sessionId, row.request_id, false)
		}
		setSessionMessages(sessionId, (current) =>
			mergeTranscript(
				current,
				loaded.messages.map(messageFromRow),
				loaded.baseline ?? current,
				liveMessageIdsRef.current.get(sessionId),
			),
		)
		if (activeIdRef.current === sessionId) setReactions(loaded.reactions)
	}

	function replaceSessionTranscript(sessionId: string, rows: LocalChatMessage[]) {
		transcriptGenerationsRef.current.set(sessionId, (transcriptGenerationsRef.current.get(sessionId) ?? 0) + 1)
		appliedSnapshotsRef.current.delete(sessionId)
		setSessionMessages(sessionId, rows)
	}

	function setSessionRunning(sessionId: string, running: boolean) {
		if (runningSessionsRef.current.has(sessionId) === running) return
		if (running) runningSessionsRef.current.add(sessionId)
		else runningSessionsRef.current.delete(sessionId)
		setRunningSessions(new Set(runningSessionsRef.current))
	}

	function setSessionRunId(sessionId: string, value: string | null) {
		setRunIds((current) => ({ ...current, [sessionId]: value }))
	}

	function setSessionStreamError(sessionId: string, value: string) {
		setStreamErrors((current) => ({ ...current, [sessionId]: value }))
	}

	function updateQueuedSteerIds(sessionId: string, update: (current: Set<number>) => Set<number>) {
		setQueuedSteerIdsBySession((current) => ({
			...current,
			[sessionId]: update(current[sessionId] ?? new Set()),
		}))
	}

	function refreshSessionTranscript(sessionId: string): Promise<void> {
		const existing = transcriptRefreshesRef.current.get(sessionId)
		if (existing) {
			existing.pending = true
			return existing.promise
		}
		const refresh = { pending: false, promise: Promise.resolve() }
		transcriptRefreshesRef.current.set(sessionId, refresh)
		refresh.promise = Promise.resolve()
			.then(async () => {
				do {
					refresh.pending = false
					if (queueDisposedRef.current) return
					try {
						const loaded = await fetchSessionTranscript(sessionId)
						if (queueDisposedRef.current) return
						if (loaded.generation !== (transcriptGenerationsRef.current.get(sessionId) ?? 0)) continue
						queryClient.setQueryData(queryKeys.sessions.messages(sessionId), loaded)
						applySessionTranscript(sessionId, loaded)
					} catch (error) {
						console.error("Chat transcript refresh failed:", error)
					}
				} while (refresh.pending)
			})
			.finally(() => {
				if (transcriptRefreshesRef.current.get(sessionId) === refresh)
					transcriptRefreshesRef.current.delete(sessionId)
			})
		return refresh.promise
	}

	function updateOutbox() {
		setOutbox([...outboxRef.current])
	}

	function sendMessage() {
		const text = draftRef.current.trim()
		const attachments = attachmentsRef.current
		if (!text && attachments.length === 0 && pendingUploadsRef.current.length === 0) return
		const item: QueuedMessage = {
			interpretCommand:
				!activeRunning &&
				!serverQueueQuery.data?.messages.length &&
				!outboxRef.current.some((item) => item.sessionId === activeIdRef.current),
			key: `queued-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			sessionId: activeIdRef.current,
			text,
			attachments: [...attachments],
			uploads: [...pendingUploadsRef.current],
			agentId: firstNonEmpty(activeSession?.agent_id) ?? null,
		}
		outboxRef.current.push(item)
		const parsed = parseSlashCommand(text)
		if (
			!(
				item.interpretCommand &&
				!item.attachments.length &&
				!item.uploads.length &&
				parsed &&
				["new", "sessions", "model", "clear", "help"].includes(parsed.name)
			)
		) {
			const target = item.sessionId ?? NEW_CHAT_KEY
			acknowledgeSentMessage(target, item.key, messageContentFromTextAndAttachments(text, item.attachments))
			setSendQueued(target, item.key, true)
		}
		pendingUploadsRef.current = []
		draftRef.current = ""
		attachmentsRef.current = []
		setDraft("")
		setPendingAttachments([])
		setUploadError("")
		setEditingMessageId(null)
		setCommandPanel(null)
		setCommandStatus(null)
		updateOutbox()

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
			item.interpretCommand &&
			item.attachments.length === 0 &&
			parsed &&
			["new", "sessions", "model", "clear", "help"].includes(parsed.name)
		) {
			await runSlashCommand(item.text, { preserveComposer: true, targetSessionId: item.sessionId ?? undefined })
		} else {
			let targetSessionId = item.sessionId
			const content = item.content ?? messageContentFromTextAndAttachments(item.text, item.attachments)
			acknowledgeSentMessage(targetSessionId ?? NEW_CHAT_KEY, item.key, content)
			if (targetSessionId && item.attachments.length === 0) {
				try {
					steerRequestKeysRef.current.add(item.key)
					const { messageId, queued } = await clara.chat.steer(targetSessionId, content, undefined, item.key)
					acknowledgeSentMessage(targetSessionId, item.key, content, messageId)
					const delivered =
						queued === false || (deliveredSteerIdsRef.current.get(targetSessionId)?.has(messageId) ?? false)
					setSendQueued(targetSessionId, item.key, !delivered)
					if (!delivered) updateQueuedSteerIds(targetSessionId, (current) => new Set([...current, messageId]))
					void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
					void reconnectActiveRun(targetSessionId)
					outboxRef.current = outboxRef.current.filter((queued) => queued !== item)
					updateOutbox()
					return
				} catch (error) {
					if (!(error instanceof ClaraApiError) || error.status !== 404) throw error
					steerRequestKeysRef.current.delete(item.key)
				}
			}
			const skill = parsed && enabledSkills.find((entry) => entry.id === parsed.name)
			const { message } = await clara.chat.enqueue({
				requestId: item.key,
				sessionId: targetSessionId,
				content,
				temperature,
				agentId: item.agentId,
				...(skill ? { skillId: skill.id } : {}),
			})
			targetSessionId = message.sessionId
			if (item.sessionId === null) {
				const pending = messagesBySessionRef.current[NEW_CHAT_KEY] ?? []
				setSessionMessages(targetSessionId, (current) => [...current, ...pending])
				setSessionMessages(NEW_CHAT_KEY, [])
				for (const pendingRow of pending)
					if (pendingRow.clientKey) setSendQueued(targetSessionId, pendingRow.clientKey, true)
			}
			acknowledgeSentMessage(targetSessionId, item.key, content, message.messageId)
			item.sessionId = targetSessionId
			for (const queued of outboxRef.current) queued.sessionId ??= targetSessionId
			if (!activeIdRef.current) {
				activeIdRef.current = targetSessionId
				session.selectSession(targetSessionId)
			}
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			void queryClient.invalidateQueries({ queryKey: ["chat-message-queue", targetSessionId] })
			if (!session.sessions.find((chat) => chat.id === targetSessionId)?.locked)
				void reconnectActiveRun(targetSessionId)
		}
		outboxRef.current = outboxRef.current.filter((queued) => queued !== item)
		updateOutbox()
	}

	async function runSlashCommand(text: string, options: SendChatMessageOptions = {}): Promise<boolean> {
		const parsed = parseSlashCommand(text)
		if (!parsed) return false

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
		await queryClient.cancelQueries({ queryKey: queryKeys.sessions.messages(targetId) })
		await clara.sessions.clearMessages(targetId)
		replaceSessionTranscript(targetId, [])
		setReactions({})
		setEditingMessageId(null)
		clearContextUsageForSession(targetId)
		setCommandStatus({ kind: "info", text: "Chat cleared." })
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(targetId) }),
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all }),
		])
	}

	async function selectModel(model: string) {
		const next = modelMatch(model)
		if (!next) throw new Error(`Model not found: ${model}`)
		if (next !== defaultModel) await saveDefaultModel.mutateAsync(next)
		if (activeSession && chatBrain === "subconscious") await session.setChatBrain(activeSession.id, "normal")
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
		if (activeRunning || historyEditRef.current) return
		const message = messages[index]
		if (message?.id === undefined) return
		setEditingMessageId(message.id)
		setEditContent(displayText(normalizeContent(message.content)))
	}

	function cancelEdit() {
		setEditingMessageId(null)
		setEditContent("")
	}

	async function replaceHistoryPrefix(sessionId: string, messageId: number) {
		const history = messagesBySessionRef.current[sessionId] ?? []
		const index = history.findIndex((message) => message.id === messageId)
		if (index < 0) throw new Error("The selected message no longer exists in this conversation")
		const retained = history.slice(0, index)
		await Promise.all([
			queryClient.cancelQueries({ queryKey: queryKeys.sessions.messages(sessionId) }),
			queryClient.cancelQueries({ queryKey: ["chat-message-queue", sessionId] }),
		])
		const saved = await clara.sessions.replaceMessages(
			sessionId,
			retained.map((message) => ({
				id: message.id,
				role: message.role,
				content: normalizeContent(message.content),
			})),
			history.at(-1)?.id ?? null,
			AbortSignal.timeout(CHAT_STREAM_IDLE_TIMEOUT_MS),
		)
		// The write's canonical response is the commit boundary. Reads and list refreshes
		// cannot turn a saved history change into a failed action or resurrect the old branch.
		replaceSessionTranscript(sessionId, saved.messages.map(messageFromRow))
		queryClient.setQueryData(queryKeys.sessions.messages(sessionId), {
			messages: saved.messages,
			reactions: saved.reactions,
			generation: transcriptGenerationsRef.current.get(sessionId),
		})
		queryClient.setQueryData(["chat-message-queue", sessionId], { messages: [], run: null, pendingSteerIds: [] })
		updateQueuedSteerIds(sessionId, () => new Set())
		setQueuedSteerKeysBySession((current) => ({ ...current, [sessionId]: new Set() }))
		if (activeIdRef.current === sessionId) {
			setReactions(saved.reactions)
			cancelEdit()
		}
		void queryClient
			.invalidateQueries({ queryKey: queryKeys.sessions.all })
			.catch((error: unknown) => console.error("Chat list refresh failed after history edit:", error))
	}

	async function revertHere(index: number) {
		const sessionId = activeId
		const messageId = messages[index]?.id
		if (!sessionId || messageId === undefined || activeRunning || historyEditRef.current) return
		historyEditRef.current = true
		setHistoryEditSessionId(sessionId)
		try {
			await replaceHistoryPrefix(sessionId, messageId)
		} catch (error) {
			notifications.show({ color: "red", title: "History edit failed", message: errorMessage(error) })
		} finally {
			historyEditRef.current = false
			setHistoryEditSessionId(null)
		}
	}

	async function saveEdit(index?: number) {
		const sessionId = activeId
		const original =
			index === undefined ? messages.find((message) => message.id === editingMessageId) : messages[index]
		if (!sessionId || original?.id === undefined || activeRunning || historyEditRef.current) return
		const text = (index === undefined ? editContent : displayText(normalizeContent(original.content))).trim()
		const originalContent = normalizeContent(original.content)
		const attachments = originalContent.parts.filter(
			(part): part is ChatAttachmentPart => part.type === "image" || part.type === "external_context",
		)
		if (!text && attachments.length === 0) return
		const agentId = activeSession?.agent_id ?? null
		historyEditRef.current = true
		setHistoryEditSessionId(sessionId)
		try {
			await replaceHistoryPrefix(sessionId, original.id)
			// Use the ordinary outbox so a failed resend retains the edited content and a retry receipt.
			const content = setTextPart(originalContent, text)
			const item: QueuedMessage = {
				key: `edit-${Date.now()}-${Math.random().toString(36).slice(2)}`,
				sessionId,
				text,
				attachments,
				uploads: [],
				agentId,
				interpretCommand: false,
				content,
			}
			outboxRef.current.push(item)
			acknowledgeSentMessage(sessionId, item.key, content)
			setSendQueued(sessionId, item.key, true)
			updateOutbox()
			queueDrainRef.current()
		} catch (error) {
			notifications.show({ color: "red", title: "History edit failed", message: errorMessage(error) })
		} finally {
			historyEditRef.current = false
			setHistoryEditSessionId(null)
		}
	}

	async function resendMessage(index: number) {
		if (messages[index]?.role === "user") return saveEdit(index)
		const sessionId = activeId
		if (!sessionId || activeRunning || historyEditRef.current) return
		const userIndex = messages.slice(0, index).findLastIndex((message) => message.role === "user")
		const firstReply = messages[userIndex + 1]
		if (userIndex < 0 || firstReply?.id === undefined) return
		const agentId = activeSession?.agent_id
		historyEditRef.current = true
		setHistoryEditSessionId(sessionId)
		try {
			await replaceHistoryPrefix(sessionId, firstReply.id)
			// Stored history already contains the original user message and attachments.
			// Start the normal chat run without appending a duplicate prompt.
			void reconnectActiveRun(sessionId, (signal) =>
				clara.chat.start({ sessionId, messages: [], temperature, agentId }, signal),
			)
		} catch (error) {
			notifications.show({ color: "red", title: "Resend failed", message: errorMessage(error) })
		} finally {
			historyEditRef.current = false
			setHistoryEditSessionId(null)
		}
	}

	async function saveAssistantEdit(edits: AssistantTextEdit[]) {
		const sessionId = activeId
		const messageId = editingMessageId
		if (!sessionId || messageId === null || activeRunning || historyEditRef.current || !edits.length) return
		const baseline = messagesBySessionRef.current[sessionId] ?? []
		historyEditRef.current = true
		setHistoryEditSessionId(sessionId)
		try {
			await queryClient.cancelQueries({ queryKey: queryKeys.sessions.messages(sessionId) })
			const saved = await clara.sessions.editAssistantMessage(
				sessionId,
				messageId,
				edits,
				AbortSignal.timeout(CHAT_STREAM_IDLE_TIMEOUT_MS),
			)
			// Corrections retain local sends and stream updates that arrived while saving.
			// The edited row itself always comes from the successful canonical write.
			const current = (messagesBySessionRef.current[sessionId] ?? []).filter((row) => row.id !== messageId)
			replaceSessionTranscript(
				sessionId,
				mergeTranscript(
					current,
					saved.messages.map(messageFromRow),
					baseline,
					liveMessageIdsRef.current.get(sessionId),
				),
			)
			queryClient.setQueryData(queryKeys.sessions.messages(sessionId), {
				messages: saved.messages,
				reactions: saved.reactions,
				baseline,
				generation: transcriptGenerationsRef.current.get(sessionId),
			})
			if (activeIdRef.current === sessionId) {
				setReactions(saved.reactions)
				cancelEdit()
			}
			void queryClient
				.invalidateQueries({ queryKey: queryKeys.sessions.all })
				.catch((error: unknown) => console.error("Chat list refresh failed after correction:", error))
		} catch (error) {
			notifications.show({ color: "red", title: "Correction failed", message: errorMessage(error) })
		} finally {
			historyEditRef.current = false
			setHistoryEditSessionId(null)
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

	function startNewThought() {
		if (newThoughtDisabled || !activeId || lastResponse?.id === undefined) return
		const sessionId = activeId,
			messageId = lastResponse.id
		void reconnectActiveRun(sessionId, (signal) =>
			clara.chat.start(
				{
					sessionId,
					messages: [],
					temperature,
					agentId: activeSession?.agent_id,
					newThoughtMessageId: messageId,
				},
				signal,
			),
		)
	}

	async function stopMessage() {
		if (!activeId || !activeRunning) return
		const controller = abortControllersRef.current.get(activeId)
		await clara.chat.stop(activeId, queuedRun?.runId ?? runIds[activeId] ?? null)
		// Let the owner of the stream reconcile the persisted transcript before it
		// releases the run guard. Clearing it here used to reopen the query-sync race.
		controller?.abort()
	}

	async function reconnectActiveRun(
		sessionId: string,
		start?: (signal: AbortSignal) => Promise<ChatRunStream | null>,
	) {
		if (runningSessionsRef.current.has(sessionId) || reconnectSessionsRef.current.has(sessionId)) return
		const controller = new AbortController()
		let connected = false
		const generation = (runGenerationsRef.current.get(sessionId) ?? 0) + 1
		runGenerationsRef.current.set(sessionId, generation)
		reconnectSessionsRef.current.add(sessionId)
		abortControllersRef.current.set(sessionId, controller)
		if (start) {
			setSessionRunning(sessionId, true)
			if (activeIdRef.current === sessionId) setCommandStatus(null)
		}
		try {
			const run = start
				? await start(controller.signal)
				: await clara.chat.reconnect(sessionId, controller.signal)
			if (!run || controller.signal.aborted) return
			connected = true
			const target = prepareReconnectAssistant(sessionId, run)
			setSessionRunning(sessionId, true)
			setSessionRunId(sessionId, run.runId)
			setSessionStreamError(sessionId, "")
			const result = await consumeChatRun(sessionId, run, controller, target)
			if (
				start &&
				activeIdRef.current === sessionId &&
				(result?.type === "empty" || (result?.type === "message" && !messageHasContent(result.content)))
			)
				setCommandStatus({ kind: "info", text: "No new thought." })
		} catch (error) {
			if (!isAbortError(error)) {
				if (start)
					notifications.show({ color: "red", title: "Generation failed", message: errorMessage(error) })
				else console.error("Chat reconnect failed:", error)
			}
		} finally {
			const ownedLiveIds = connected ? liveMessageIdsRef.current.get(sessionId) : undefined
			if (runGenerationsRef.current.get(sessionId) === generation) {
				if (abortControllersRef.current.get(sessionId) === controller)
					abortControllersRef.current.delete(sessionId)
				if (connected || start) {
					setSessionRunning(sessionId, false)
					setSessionRunId(sessionId, null)
				}
			}
			reconnectSessionsRef.current.delete(sessionId)
			// Release discovery immediately, but protect completed live rows until reconciliation
			// has merged its snapshot. A new run owns a different set and cannot be cleared here.
			const reconcile = !controller.signal.aborted ? refreshSessionTranscript(sessionId) : Promise.resolve()
			if (connected) {
				void reconcile.finally(() => {
					if (liveMessageIdsRef.current.get(sessionId) !== ownedLiveIds) return
					liveMessageIdsRef.current.delete(sessionId)
					setActiveAssistantIds((current) => ({ ...current, [sessionId]: null }))
				})
				void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			}
		}
	}

	function prepareReconnectAssistant(sessionId: string, run: ChatRunStream): StreamTarget {
		const clientKey = `reconnect-${run.runId ?? run.assistantMessageId ?? Date.now()}`
		// Anchor on the root row when the run has been steered: the stream replays every
		// text event from the start, so the client re-splits from the root and follows.
		const anchorId = run.originalAssistantMessageId ?? run.assistantMessageId
		liveMessageIdsRef.current.set(
			sessionId,
			new Set([anchorId, run.assistantMessageId].filter((id): id is number => id !== null)),
		)
		setActiveAssistantIds((current) => ({ ...current, [sessionId]: run.assistantMessageId }))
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
		// A steer changes the target row, so subsequent content belongs to the fresh row.
		let target: StreamTarget = initialTarget
		let currentRun = run
		let lastEventIndex = -1
		let streamedContent = textContent("")
		let result: Awaited<ReturnType<typeof clara.chat.readStream>>
		let reconnectDelay = 250
		let retryNotice = false
		const clearRetryNotice = () => {
			if (retryNotice && activeIdRef.current === sessionId) setCommandStatus(null)
		}
		for (;;) {
			try {
				result = await clara.chat.readStream(currentRun.body, {
					signal: controller.signal,
					requireEndEvent: currentRun.requiresEndEvent,
					initialContent: streamedContent,
					afterEventIndex: lastEventIndex,
					// Navigation only changes what is rendered. It must not stop consuming or
					// persisting a run that belongs to another session.
					isActive: () => !controller.signal.aborted,
					onEventIndex: (eventIndex) => {
						lastEventIndex = Math.max(lastEventIndex, eventIndex)
					},
					onContent: (content) => {
						streamedContent = content
						updateStreamTarget(sessionId, target, content)
					},
					onContextUsage: (usage) => rememberContextUsage(sessionId, usage),
					onNotice: (text) => {
						if (activeIdRef.current === sessionId) setCommandStatus({ kind: "info", text })
					},
					onRetry: (attempt) => {
						retryNotice = true
						updateStreamTarget(sessionId, target, streamedContent, true)
						if (activeIdRef.current === sessionId)
							setCommandStatus({ kind: "info", text: `↻ Retrying · attempt ${attempt + 1}` })
					},
					onSteer: (steer) => {
						const delivered = deliveredSteerIdsRef.current.get(sessionId) ?? new Set<number>()
						for (const id of steer.deliveredIds) delivered.add(id)
						deliveredSteerIdsRef.current.set(sessionId, delivered)
						streamedContent = textContent("")
						updateQueuedSteerIds(sessionId, (current) => {
							if (!steer.deliveredIds.some((id) => current.has(id))) return current
							const next = new Set(current)
							for (const id of steer.deliveredIds) next.delete(id)
							return next
						})
						applyAssistantSplit(sessionId, steer.assistantMessageId, target, steer.deliveredIds)
						liveMessageIdsRef.current.get(sessionId)?.add(steer.assistantMessageId)
						setActiveAssistantIds((current) => ({
							...current,
							[sessionId]: Math.max(run.assistantMessageId ?? 0, steer.assistantMessageId),
						}))
						for (const row of messagesBySessionRef.current[sessionId] ?? []) {
							if (row.id !== undefined && steer.deliveredIds.includes(row.id) && row.clientKey)
								setSendQueued(sessionId, row.clientKey, false)
						}
						target = {
							assistantId: steer.assistantMessageId,
							clientKey: `steer-${steer.assistantMessageId}`,
							removeOnEmpty: true,
						}
					},
				})
				break
			} catch (error) {
				if (controller.signal.aborted || isAbortError(error)) {
					clearRetryNotice()
					return
				}
				await waitForChatReconnect(reconnectDelay, controller.signal)
				reconnectDelay = Math.min(5_000, reconnectDelay * 2)
				const resumed = await reconnectChatStream(
					sessionId,
					currentRun.runId,
					lastEventIndex,
					controller.signal,
				)
				if (!resumed) {
					clearRetryNotice()
					await refreshSessionTranscript(sessionId)
					return
				}
				currentRun = resumed
			}
		}
		clearRetryNotice()
		if (controller.signal.aborted) return

		if (result.type === "error") {
			if (activeIdRef.current === sessionId) {
				setSessionStreamError(sessionId, result.error)
				notifications.show({ color: "red", title: "Chat failed", message: result.error })
				notifyBrowser("Clara failed", result.error)
			}
			if (target.removeOnEmpty && !messageHasContent(streamedContent)) removeStreamTarget(sessionId, target)
		} else if (result.type === "empty") {
			if (target.removeOnEmpty) removeStreamTarget(sessionId, target)
		} else if (target.removeOnEmpty && !messageHasContent(result.content)) {
			removeStreamTarget(sessionId, target)
		} else {
			updateStreamTarget(sessionId, target, result.content)
			if (activeIdRef.current === sessionId) {
				notifyBrowser(
					"Clara finished",
					displayText(result.content)
						.replace(/<think>[\s\S]*?(<\/think>|$)/g, "")
						.trim()
						.slice(0, 120) || "Reply completed.",
				)
			}
		}
		return result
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

	function updateStreamTarget(sessionId: string, target: StreamTarget, content: MessageContent, replace = false) {
		setSessionMessages(sessionId, (current) => {
			let found = false
			const next = current.map((message) => {
				if (target.assistantId !== null && message.id === target.assistantId) {
					found = true
					return {
						...message,
						content: replace ? content : mergeStreamContent(message.content, content),
						...(replace ? { streamRevision: (message.streamRevision ?? 0) + 1 } : {}),
					}
				}
				if (message.clientKey === target.clientKey) {
					found = true
					return {
						...message,
						id: target.assistantId ?? message.id,
						content: replace ? content : mergeStreamContent(message.content, content),
						...(replace ? { streamRevision: (message.streamRevision ?? 0) + 1 } : {}),
					}
				}
				return message
			})
			return found
				? next
				: [
						...next,
						{
							role: "assistant",
							id: target.assistantId ?? undefined,
							clientKey: target.clientKey,
							content,
							...(replace ? { streamRevision: 1 } : {}),
						},
					]
		})
	}

	function removeStreamTarget(sessionId: string, target: StreamTarget) {
		setSessionMessages(sessionId, (current) =>
			current.filter((message) => {
				if (target.assistantId !== null && message.id === target.assistantId) return false
				return message.clientKey !== target.clientKey
			}),
		)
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
		if (activeRunning) return "Write another message — it will be saved in the queue"
		return "Ask Clara"
	}

	return (
		<div className="chat-screen">
			<MessageList
				sessionKey={activeId ?? NEW_CHAT_KEY}
				messages={messages}
				reactions={reactions}
				isRunning={activeRunning}
				activeAssistantId={activeRunning ? displayAssistantId : null}
				isLoading={messagesQuery.isLoading}
				streamError={
					activeSession?.history_error ??
					(messagesQuery.error ? errorMessage(messagesQuery.error) : streamError)
				}
				queuedSteerKeys={queuedSteerKeys}
				queuedSteerIds={queuedSteerIds}
				sendingKeys={sendingKeys}
				editingIndex={editingIndex}
				historyEditBusy={historyEditBusy}
				editContent={editContent}
				viewportRef={bindChatViewport}
				onEditContentChange={setEditContent}
				onStartEdit={startEdit}
				onSaveEdit={() => void saveEdit()}
				onSaveAssistantEdit={(edits) => void saveAssistantEdit(edits)}
				onResend={(index) => void resendMessage(index)}
				onRevert={(index) => void revertHere(index)}
				onCancelEdit={cancelEdit}
				onReact={(id, type) => void react(id, type)}
			/>

			<div className="composer-area">
				{recallPreparation.isFetching && (
					<div role="status" className="chat-recall-status">
						<Spinner size="xs" />
						<Text size="sm" tone="dimmed">
							Preparing memories…
						</Text>
					</div>
				)}
				{recallPreparation.isError && !activeRunning && (
					<div role="status" className="chat-recall-status">
						<Text size="sm" tone="danger">
							Memories could not be prepared.
						</Text>
						<button type="button" onClick={() => void recallPreparation.refetch()}>
							Retry
						</button>
					</div>
				)}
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

				{activeRunning && !activeSession?.locked ? (
					<div className="composer-processing-status" role="status" aria-live="polite">
						<Spinner size="xs" />
						<Text size="sm" tone="dimmed">
							{queuedRun?.phase === "preparing"
								? "Preparing response..."
								: activeId &&
									  activity[activeId]?.runId === (runIds[activeId] ?? queuedRun?.runId) &&
									  activity[activeId]?.label
									? activity[activeId].label
									: "Processing..."}
						</Text>
					</div>
				) : null}

				{commandStatus || commandBusy ? (
					<Text size="sm" tone={commandStatus?.kind === "error" ? "danger" : "dimmed"}>
						{commandBusy ? "Working..." : commandStatus?.text}
					</Text>
				) : null}

				<div className="composer-outbox" aria-label="Queued sends">
					{!activeSession?.locked &&
						serverQueueQuery.data?.messages
							.filter((item) => item.status === "failed")
							.map((item) => (
								<div key={`server-${item.id}`} className="composer-queued-message" role="status">
									<Text size="sm" tone={item.status === "failed" ? "danger" : "dimmed"}>
										{item.status === "failed" ? `Send failed: ${item.error}` : "Queued"}:{" "}
										{displayText(item.content) || "Attachments"}
									</Text>
									{item.status === "failed" && (
										<button
											type="button"
											onClick={() =>
												void clara.chat
													.retryQueued(item.sessionId, item.id)
													.then(() =>
														queryClient.invalidateQueries({
															queryKey: ["chat-message-queue", item.sessionId],
														}),
													)
													.catch((error: unknown) =>
														notifications.show({
															color: "red",
															title: "Retry failed",
															message: errorMessage(error),
														}),
													)
											}
										>
											Retry
										</button>
									)}
								</div>
							))}
					{outbox
						.filter((item) => item.error && (item.sessionId === activeId || (!item.sessionId && !activeId)))
						.map((item) => (
							<div key={item.key} className="composer-queued-message" role="status">
								<Text size="sm" tone={item.error ? "danger" : "dimmed"}>
									{item.error ? `Send failed: ${item.error}` : "Sending"}:{" "}
									{item.text || "Attachments"}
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
					onNewThought={startNewThought}
					newThoughtDisabled={Boolean(newThoughtDisabled)}
					onSubmit={() => void sendMessage()}
					placeholder={placeholder()}
					canSend={
						Boolean(draft.trim()) || pendingAttachments.length > 0 || pendingUploadsRef.current.length > 0
					}
					isRunning={activeRunning}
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

			{contextSessionId === activeId && activeId && !activeSession?.locked && (
				<ChatContextInspector
					sessionId={activeId}
					temperature={temperature}
					onClose={() => setContextSessionId(null)}
				/>
			)}
			<ChatSettingsSheet
				listeningMode={activeSession?.listening_mode ?? "disabled"}
				voiceDisabled={!activeId || archivedMode || Boolean(activeSession?.locked) || session.isMutating}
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

function hasPendingToolJob(value: unknown): boolean {
	const content = normalizeContent(value)
	const finished = new Set(
		content.parts.flatMap((part) =>
			part.type === "tool_result" && part.id.startsWith("job-result:")
				? [part.id.slice("job-result:".length)]
				: [],
		),
	)
	return content.parts.some((part) => {
		if (part.type !== "tool_result" || !part.result.startsWith("Tool job accepted.")) return false
		const match = /"job_id"\s*:\s*"([^"]+)"/.exec(part.result)
		return !!match && !finished.has(match[1])
	})
}

async function loadSessionMessages(sessionId: string): Promise<{
	messages: Message[]
	reactions: Record<number, ReactionType>
}> {
	const signal = AbortSignal.timeout(CHAT_STREAM_IDLE_TIMEOUT_MS)
	const [messages, reactions] = await Promise.all([
		clara.sessions.messages(sessionId, signal),
		clara.sessions.reactions(sessionId, signal),
	])
	return { messages, reactions }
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

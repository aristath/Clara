import {
	ClaraApiError,
	deviceSettingsFromSettings,
	displayText,
	errorMessage,
	firstNonEmpty,
	imagePartFromAsset,
	isAbortError,
	messageContentFromTextAndImages,
	normalizeContent,
	parseSlashCommand,
	SLASH_COMMANDS,
	setTextPart,
	textContent,
	type ChatContextUsage,
	type ChatRunStream,
	type ImagePart,
	type LocalChatMessage,
	type MessageContent,
	type Message,
	type ReactionType,
} from "@clara/shared"
import { notifications } from "@mantine/notifications"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { clara } from "@/client"
import { ErrorPane, LoadingPane } from "@/components/DataState"
import { queryKeys } from "@/query-keys"
import { useSetHeaderActions } from "@/shell/header-actions"
import { Text } from "@/ui"
import { ChatActions } from "./ChatActions"
import { ChatSettingsSheet } from "./ChatSettingsSheet"
import { Composer } from "./composer/Composer"
import { SlashPanel } from "./composer/SlashPanel"
import { SlashSuggestions } from "./composer/SlashSuggestions"
import type { CommandPanelMode, SlashItem } from "./composer/slash-types"
import { MessageList } from "./messages/MessageList"
import { hasMessageBody, messageFromRow, steerSplitRows } from "./message-utils"
import { DeleteSessionModal } from "./sessions/DeleteSessionModal"
import { RenameSessionModal } from "./sessions/RenameSessionModal"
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

interface SendChatMessageOptions {
	skillId?: string
	imageOverride?: ImagePart[]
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
	const archivedMode = session.archivedMode

	const [draft, setDraft] = useState("")
	// Keep each session's optimistic and live transcript independently. A single
	// message array is not enough: creating/selecting a session and navigating
	// during a run are asynchronous, and either transition used to overwrite the
	// active stream with another session's query snapshot.
	const [messagesBySession, setMessagesBySession] = useState<Record<string, LocalChatMessage[]>>({})
	const [reactions, setReactions] = useState<Record<number, ReactionType>>({})
	const [editingIndex, setEditingIndex] = useState<number | null>(null)
	const [editContent, setEditContent] = useState("")
	const [temperature, setTemperature] = useState(() => readStoredTemperature())
	const [runningSessionId, setRunningSessionId] = useState<string | null>(null)
	const [startingSessionId, setStartingSessionId] = useState<string | null>(null)
	const [runId, setRunId] = useState<string | null>(null)
	const [streamError, setStreamError] = useState("")
	const [commandPanel, setCommandPanel] = useState<CommandPanelMode>(null)
	const [commandBusy, setCommandBusy] = useState(false)
	const [commandStatus, setCommandStatus] = useState<{ kind: "info" | "error"; text: string } | null>(null)
	const [pendingImages, setPendingImages] = useState<ImagePart[]>([])
	const [uploadError, setUploadError] = useState("")
	const [contextUsage, setContextUsage] = useState<ChatContextUsage | null>(null)
	const [contextUsageBySession, setContextUsageBySession] = useState<Record<string, number>>(() =>
		loadContextUsageCache(),
	)
	const [settingsOpen, setSettingsOpen] = useState(false)
	const [renameTarget, setRenameTarget] = useState(activeSession)
	const [showRename, setShowRename] = useState(false)
	const [showDelete, setShowDelete] = useState(false)
	const [queuedSteerKeys, setQueuedSteerKeys] = useState<Set<string>>(() => new Set())
	const [queuedSteerIds, setQueuedSteerIds] = useState<Set<number>>(() => new Set())

	const abortRef = useRef<AbortController | null>(null)
	const viewportRef = useRef<HTMLDivElement>(null)
	const activeIdRef = useRef<string | null>(null)
	const runningSessionIdRef = useRef<string | null>(null)
	const reconnectSessionRef = useRef<string | null>(null)
	const runGenerationRef = useRef(0)
	const dirtyTranscriptsRef = useRef(new Set<string>())
	const preparingSendRef = useRef(false)
	const startingSessionIdRef = useRef<string | null>(null)
	const steerRequestRef = useRef<string | null>(null)
	const failedDraftsRef = useRef(new Map<string, { text: string; images: ImagePart[] }>())
	// Set while the user viewed another session (or no session) during a run, so that
	// returning to the running session can tell "I left and came back" (reload the
	// transcript — the list was overwritten) apart from "the run just started here"
	// (no reload — it would clobber the optimistic rows).
	const leftRunningSessionRef = useRef(false)

	const isRunning = Boolean(runningSessionId ?? startingSessionId)
	// Composer steering state is per-session: a run active in ANOTHER session must not
	// turn this session's composer into a steering input (or show a Stop for it).
	const activeRunning = runningSessionId !== null && runningSessionId === activeId
	const anotherSessionRunning = runningSessionId !== null && runningSessionId !== activeId
	const messages = useMemo(() => (activeId ? (messagesBySession[activeId] ?? []) : []), [activeId, messagesBySession])

	const settingsQuery = useQuery({ queryKey: queryKeys.settings, queryFn: () => clara.settings.get() })
	const healthQuery = useQuery({ queryKey: queryKeys.health, queryFn: () => clara.health.get() })
	const skillsQuery = useQuery({ queryKey: queryKeys.skills, queryFn: () => clara.skills.list(), staleTime: 60_000 })

	const messagesQuery = useQuery({
		queryKey: queryKeys.sessions.messages(activeId),
		queryFn: () => (activeId ? loadSessionMessages(activeId) : Promise.resolve({ messages: [], reactions: {} })),
		enabled: Boolean(activeId),
		staleTime: isRunning ? Infinity : 0,
	})

	const uploadMutation = useMutation({
		mutationFn: async (files: File[]) =>
			Promise.all(
				files.map(async (file) =>
					imagePartFromAsset(await clara.assets.upload(file), { urlForAsset: clara.assets.url }),
				),
			),
		onSuccess: (images) => {
			setPendingImages((current) => [...current, ...images])
			setUploadError("")
		},
		onError: (error) => setUploadError(errorMessage(error)),
	})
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

	// While a run is active the composer stays open: sending then queues a steer
	// for the next step boundary instead of starting a new run.
	const chatInputDisabled =
		archivedMode || startingSessionId !== null || anotherSessionRunning || commandBusy || uploadMutation.isPending

	useEffect(() => {
		activeIdRef.current = activeId
	}, [activeId])

	useEffect(() => {
		runningSessionIdRef.current = runningSessionId
		session.setPollingPaused(Boolean(runningSessionId))
	}, [runningSessionId, session])

	useEffect(() => {
		window.localStorage.setItem(TEMPERATURE_KEY, String(temperature))
	}, [temperature])

	// Load the active session's messages and reconnect to any in-progress run. Kept as an
	// effect (not the render-phase data-sync remedy) because it drives the streaming-reconnect
	// lifecycle defined below; restructuring it risks regressing the primary chat feature.
	/* eslint-disable react-hooks/set-state-in-effect -- streaming reconnect lifecycle; reconnectActiveRun is declared below */
	useEffect(() => {
		if (!activeId) {
			if (runningSessionId !== null) leftRunningSessionRef.current = true
			setReactions({})
			setEditingIndex(null)
			return
		}
		const failedDraft = failedDraftsRef.current.get(activeId)
		if (failedDraft) {
			failedDraftsRef.current.delete(activeId)
			setDraft(failedDraft.text)
			setPendingImages(failedDraft.images)
		}
		if (runningSessionId === activeId) {
			// The session-scoped local transcript kept receiving the stream while it
			// was off-screen. Do not replace it with an older persisted snapshot.
			leftRunningSessionRef.current = false
			return
		}
		if (runningSessionId !== null) leftRunningSessionRef.current = true
		if (!messagesQuery.data) {
			// Switched to a not-yet-loaded session: clear so the previous chat never lingers.
			setReactions({})
			setEditingIndex(null)
			setStreamError("")
			setContextUsage(null)
			setQueuedSteerKeys(new Set())
			setQueuedSteerIds(new Set())
			return
		}
		if (dirtyTranscriptsRef.current.has(activeId)) return
		setSessionMessages(activeId, messagesQuery.data.messages.map(messageFromRow))
		setReactions(messagesQuery.data.reactions)
		setEditingIndex(null)
		setStreamError("")
		setContextUsage(null)
		setQueuedSteerKeys(new Set())
		setQueuedSteerIds(new Set())
		if (!archivedMode && !runningSessionId) void reconnectActiveRun(activeId)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- reconnect lifecycle is intentionally owned by this effect
	}, [activeId, archivedMode, messagesQuery.data, runningSessionId])
	/* eslint-enable react-hooks/set-state-in-effect */

	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState !== "visible") return
			const sessionId = activeIdRef.current
			if (!sessionId || runningSessionIdRef.current) return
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

	useEffect(() => {
		const viewport = viewportRef.current
		if (!viewport || typeof viewport.scrollTo !== "function") return
		viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" })
	}, [messages, runningSessionId])

	useEffect(() => {
		return () => abortRef.current?.abort()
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
				onNewChat={() => void session.create()}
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
		if (activeId) return activeId
		const created = await session.create()
		return created.id
	}

	async function sendMessage() {
		const text = draft.trim()
		if (archivedMode || (!text && pendingImages.length === 0)) return
		if (preparingSendRef.current || startingSessionIdRef.current) return
		const liveSessionId = runningSessionIdRef.current
		if (liveSessionId) {
			if (liveSessionId === activeIdRef.current) await sendSteerMessage(text, liveSessionId)
			return
		}
		if (chatInputDisabled) return
		// While a run is active in THIS session the composer is a steering input: the text
		// (and any attached images) queue for the next step boundary, never a slash command.
		if (activeRunning) {
			await sendSteerMessage(text)
			return
		}
		if (text.startsWith("/") && pendingImages.length === 0) {
			const handled = await runSlashCommand(text)
			if (handled) return
		}
		await sendChatMessage(text)
	}

	async function sendChatMessage(text: string, options: SendChatMessageOptions = {}) {
		const images = options.imageOverride ?? pendingImages
		if (archivedMode || (!text && images.length === 0)) return
		if (preparingSendRef.current) return
		preparingSendRef.current = true

		const generation = ++runGenerationRef.current
		let targetSessionId: string
		let targetIsActive: boolean
		let targetWillBeActive: boolean
		let existingMessages: LocalChatMessage[]
		try {
			targetSessionId = options.targetSessionId ?? (await ensureSession())
			targetIsActive = activeIdRef.current === targetSessionId
			targetWillBeActive = targetIsActive || (options.targetSessionId === undefined && activeId === null)
			const localTranscript = messagesBySession[targetSessionId]
			existingMessages =
				options.existingOverride ??
				localTranscript ??
				(await loadSessionMessages(targetSessionId)).messages.map(messageFromRow)
		} catch (error) {
			preparingSendRef.current = false
			throw error
		}
		const content = options.contentOverride ?? messageContentFromTextAndImages(text, images)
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

		if (targetWillBeActive) {
			setDraft("")
			setCommandPanel(null)
			setCommandStatus(null)
			setPendingImages([])
			setUploadError("")
			setEditingIndex(null)
			setStreamError("")
			setContextUsage(null)
		}
		setSessionMessages(targetSessionId, [...existingMessages, userMessage, assistantMessage])

		const controller = new AbortController()
		abortRef.current = controller
		startingSessionIdRef.current = targetSessionId
		setStartingSessionId(targetSessionId)
		runningSessionIdRef.current = targetSessionId
		setRunningSessionId(targetSessionId)
		setRunId(null)
		preparingSendRef.current = false
		let userPersisted = false

		try {
			const persistedUser = await clara.sessions.appendMessage(targetSessionId, "user", content)
			userPersisted = true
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
			setRunId(run.runId)
			if (runGenerationRef.current === generation) {
				startingSessionIdRef.current = null
				setStartingSessionId(null)
			}
			await consumeChatRun(targetSessionId, run, controller, {
				assistantId: run.assistantMessageId,
				clientKey: assistantKey,
				removeOnEmpty: true,
			})
		} catch (error) {
			if (!isAbortError(error)) {
				const message = error instanceof Error ? error.message : String(error)
				const targetStillVisible =
					activeIdRef.current === targetSessionId || (activeIdRef.current === null && targetWillBeActive)
				if (!userPersisted) {
					if (targetStillVisible) {
						// The server never accepted this message. Put its exact composer payload
						// back instead of letting reconciliation erase the only remaining copy.
						setDraft(text)
						setPendingImages(images)
					} else {
						failedDraftsRef.current.set(targetSessionId, { text, images })
					}
					setSessionMessages(targetSessionId, (current) =>
						current.filter((item) => item.clientKey !== userKey && item.clientKey !== assistantKey),
					)
					dirtyTranscriptsRef.current.delete(targetSessionId)
				}
				if (activeIdRef.current === targetSessionId) {
					setStreamError(message)
				}
				if (userPersisted) {
					updateMessageByKey(targetSessionId, assistantKey, {
						...assistantMessage,
						content: textContent(`Error: ${message}`),
					})
				}
				notifications.show({ color: "red", title: "Chat failed", message })
			}
		} finally {
			// Reconcile while the run guard is still active. Clearing running state
			// first lets the query-sync effect restore its stale pre-send snapshot and
			// visibly remove both the user row and streamed reasoning.
			await refreshSessionTranscript(targetSessionId)
			await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			// A newer run may already own this session (a steer that fell back to a
			// fresh send while this run was tearing down) — never clobber it.
			if (runGenerationRef.current === generation) {
				preparingSendRef.current = false
				startingSessionIdRef.current = null
				setStartingSessionId(null)
				if (abortRef.current === controller) abortRef.current = null
				if (runningSessionIdRef.current === targetSessionId) runningSessionIdRef.current = null
				setRunningSessionId(null)
				setRunId(null)
				setQueuedSteerKeys(new Set())
				setQueuedSteerIds(new Set())
			}
		}
	}

	async function sendSteerMessage(text: string, targetOverride?: string) {
		const images = pendingImages
		if (archivedMode || (!text && images.length === 0)) return
		if (steerRequestRef.current) return
		const targetSessionId = targetOverride ?? runningSessionIdRef.current ?? runningSessionId
		if (!targetSessionId) return
		const targetAgentId = firstNonEmpty(activeSession?.agent_id) ?? null
		const content = messageContentFromTextAndImages(text, images)
		// Local de-dup key. crypto.randomUUID() is unavailable on Clara's plain-HTTP LAN deployment.
		const keySeed = `${Date.now()}-${Math.random().toString(36).slice(2)}`
		const steerKey = `user-steer-${keySeed}`
		steerRequestRef.current = steerKey
		const steerMessage: LocalChatMessage = { role: "user", content, clientKey: steerKey }

		setDraft("")
		setPendingImages([])
		setUploadError("")
		setEditingIndex(null)
		setSessionMessages(targetSessionId, (current) => [...current, steerMessage])
		setQueuedSteerKeys((current) => new Set(current).add(steerKey))

		try {
			const result = await clara.chat.steer(targetSessionId, content)
			updateMessageByKey(targetSessionId, steerKey, { ...steerMessage, id: result.messageId })
			setQueuedSteerKeys((current) => {
				if (!current.has(steerKey)) return current
				const next = new Set(current)
				next.delete(steerKey)
				return next
			})
			setQueuedSteerIds((current) => new Set(current).add(result.messageId))
		} catch (error) {
			if (isAbortError(error)) return
			setQueuedSteerKeys((current) => {
				if (!current.has(steerKey)) return current
				const next = new Set(current)
				next.delete(steerKey)
				return next
			})
			if (error instanceof ClaraApiError && error.status === 404) {
				// The run ended before the steer was accepted: drop the optimistic row and
				// send the same content as a regular new turn in the original session.
				const loaded = await loadSessionMessages(targetSessionId)
				if (steerRequestRef.current === steerKey) steerRequestRef.current = null
				await sendChatMessage(text, {
					imageOverride: images,
					existingOverride: loaded.messages.map(messageFromRow),
					targetSessionId,
					agentId: targetAgentId,
				})
				return
			}
			// Any other failure means the steer was never accepted, so nothing was
			// persisted. Restore the draft (text and images) and surface the error so
			// the user can retry instead of losing the message.
			setSessionMessages(targetSessionId, (current) =>
				current.filter((message) => message.clientKey !== steerKey),
			)
			if (activeIdRef.current === targetSessionId) {
				setDraft(text)
				setPendingImages(images)
			} else {
				failedDraftsRef.current.set(targetSessionId, { text, images })
			}
			const message = errorMessage(error)
			setStreamError(message)
			notifications.show({ color: "red", title: "Steer failed", message })
		} finally {
			if (steerRequestRef.current === steerKey) steerRequestRef.current = null
		}
	}

	async function runSlashCommand(text: string): Promise<boolean> {
		const parsed = parseSlashCommand(text)
		if (!parsed) return false
		const skill = enabledSkills.find((item) => item.id === parsed.name)
		if (skill) {
			if (parsed.args.length === 0) {
				setCommandStatus({ kind: "error", text: `Add a request after /${skill.id}.` })
				return true
			}
			setCommandStatus({ kind: "info", text: `Using skill: ${skill.name}` })
			await sendChatMessage(text, { skillId: skill.id })
			return true
		}

		setCommandBusy(true)
		try {
			switch (parsed.name) {
				case "new":
					await session.create()
					setDraft("")
					setCommandStatus({ kind: "info", text: "New chat created." })
					return true
				case "sessions":
					setDraft("")
					setCommandPanel("sessions")
					setCommandStatus(null)
					return true
				case "model":
					if (parsed.args.length === 0) {
						setDraft("")
						setCommandPanel("models")
						setCommandStatus(null)
						return true
					}
					await selectModel(parsed.args.join(" "))
					setDraft("")
					return true
				case "clear":
					await clearCurrentChat()
					setDraft("")
					return true
				case "compact":
					await compactCurrentChat()
					setDraft("")
					return true
				case "help":
					setDraft("")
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

	async function clearCurrentChat() {
		if (!activeId) return
		await clara.sessions.clearMessages(activeId)
		setSessionMessages(activeId, [])
		setReactions({})
		setPendingImages([])
		setEditingIndex(null)
		clearContextUsageForSession(activeId)
		setCommandStatus({ kind: "info", text: "Chat cleared." })
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(activeId) }),
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all }),
		])
	}

	async function compactCurrentChat() {
		if (!activeId) return
		if (messages.length === 0) {
			setCommandStatus({ kind: "info", text: "Nothing to compact." })
			return
		}
		setCommandStatus({ kind: "info", text: "Compacting chat..." })
		clearContextUsageForSession(activeId)
		await clara.sessions.compact(activeId)
		const loaded = await loadSessionMessages(activeId)
		setSessionMessages(activeId, loaded.messages.map(messageFromRow))
		queryClient.setQueryData(queryKeys.sessions.messages(activeId), loaded)
		setReactions(loaded.reactions)
		setEditingIndex(null)
		setContextUsage(null)
		setCommandStatus({ kind: "info", text: "Chat compacted." })
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(activeId) })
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
		const images = originalContent.parts.filter((part): part is ImagePart => part.type === "image")
		if (!text && images.length === 0) return
		const truncated = await truncateAt(editingIndex)
		cancelEdit()
		if (truncated) {
			await sendChatMessage(text, {
				imageOverride: images,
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
		if (!runningSessionId) return
		const controller = abortRef.current
		await clara.chat.stop(runningSessionId, runId)
		// Let the owner of the stream reconcile the persisted transcript before it
		// releases the run guard. Clearing it here used to reopen the query-sync race.
		controller?.abort()
	}

	async function reconnectActiveRun(sessionId: string) {
		if (runningSessionIdRef.current || reconnectSessionRef.current === sessionId) return
		const controller = new AbortController()
		let connected = false
		reconnectSessionRef.current = sessionId
		abortRef.current = controller
		try {
			const run = await clara.chat.reconnect(sessionId, controller.signal)
			if (!run || controller.signal.aborted || activeIdRef.current !== sessionId) return
			connected = true
			markSessionTranscriptDirty(sessionId)
			const target = prepareReconnectAssistant(sessionId, run)
			runningSessionIdRef.current = sessionId
			setRunningSessionId(sessionId)
			setRunId(run.runId)
			setStreamError("")
			setContextUsage(null)
			await consumeChatRun(sessionId, run, controller, target)
		} catch (error) {
			if (!isAbortError(error)) console.error("Chat reconnect failed:", error)
		} finally {
			if (connected) {
				await refreshSessionTranscript(sessionId)
				await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			}
			if (abortRef.current === controller) abortRef.current = null
			if (runningSessionIdRef.current === sessionId) runningSessionIdRef.current = null
			if (reconnectSessionRef.current === sessionId) reconnectSessionRef.current = null
			if (activeIdRef.current === sessionId) {
				setRunningSessionId(null)
				setRunId(null)
			}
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
		const result = await clara.chat.readStream(run.body, {
			// Navigation only changes what is rendered. It must not stop consuming or
			// persisting a run that belongs to another session.
			isActive: () => !controller.signal.aborted,
			onVisibleText: (visibleText) => {
				updateStreamTarget(sessionId, target, visibleText)
			},
			onContextUsage: (usage) => {
				if (activeIdRef.current === sessionId) rememberContextUsage(sessionId, usage)
			},
			onSteer: (steer) => {
				if (activeIdRef.current === sessionId) {
					setQueuedSteerIds((current) => {
						if (!steer.deliveredIds.some((id) => current.has(id))) return current
						const next = new Set(current)
						for (const id of steer.deliveredIds) next.delete(id)
						return next
					})
				}
				applyAssistantSplit(sessionId, steer.assistantMessageId, target, steer.deliveredIds)
				target = {
					assistantId: steer.assistantMessageId,
					clientKey: `steer-${steer.assistantMessageId}`,
					removeOnEmpty: true,
				}
			},
		})
		if (controller.signal.aborted) return

		if (result.type === "compact") {
			await refreshCompactedSession(sessionId)
			notifyBrowser("Clara compacted", "Context was compacted.")
		} else if (result.type === "error") {
			if (activeIdRef.current === sessionId) {
				setStreamError(result.error)
				notifications.show({ color: "red", title: "Chat failed", message: result.error })
				notifyBrowser("Clara failed", result.error)
			}
			if (target.removeOnEmpty && !result.visibleText.trim()) removeStreamTarget(sessionId, target)
		} else if (result.type === "empty") {
			if (target.removeOnEmpty) removeStreamTarget(sessionId, target)
		} else if (target.removeOnEmpty && !result.text.trim()) {
			removeStreamTarget(sessionId, target)
		} else {
			updateStreamTarget(sessionId, target, result.text)
			if (activeIdRef.current === sessionId) {
				notifyBrowser("Clara finished", result.text.trim().slice(0, 120) || "Reply completed.")
			}
		}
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

	function updateStreamTarget(sessionId: string, target: StreamTarget, visibleText: string) {
		setSessionMessages(sessionId, (current) =>
			current.map((message) => {
				if (target.assistantId !== null && message.id === target.assistantId) {
					return { ...message, content: textContent(visibleText) }
				}
				if (message.clientKey === target.clientKey) {
					return { ...message, id: target.assistantId ?? message.id, content: textContent(visibleText) }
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
		setContextUsage(usage)
		setContextUsageBySession((current) => {
			const next = { ...current, [sessionId]: usage.totalTokens }
			saveContextUsageCache(next)
			return next
		})
	}

	function clearContextUsageForSession(sessionId: string) {
		setContextUsage(null)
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
		if (startingSessionId) return "Waiting for Clara to accept this message"
		if (activeRunning) return "Steer Clara — delivered at her next step"
		if (anotherSessionRunning) return "Clara is finishing another chat"
		return "Ask Clara"
	}

	return (
		<div className="chat-screen">
			<MessageList
				messages={messages}
				reactions={reactions}
				isRunning={activeRunning}
				isLoading={messagesQuery.isLoading}
				streamError={streamError}
				queuedSteerKeys={queuedSteerKeys}
				queuedSteerIds={queuedSteerIds}
				editingIndex={editingIndex}
				editContent={editContent}
				viewportRef={viewportRef}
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

				<Composer
					draft={draft}
					onDraftChange={setDraft}
					onKeyDown={handleKeyDown}
					onSubmit={() => void sendMessage()}
					placeholder={placeholder()}
					disabled={chatInputDisabled}
					canSend={Boolean(draft.trim()) || pendingImages.length > 0}
					isRunning={activeRunning && startingSessionId === null}
					onStop={() => void stopMessage()}
					uploading={uploadMutation.isPending}
					onUpload={(files) => uploadMutation.mutate(files)}
					pendingImages={pendingImages}
					uploadError={uploadError}
					onRemoveImage={(index) => setPendingImages((current) => current.filter((_, i) => i !== index))}
				/>
			</div>

			<ChatSettingsSheet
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
		</div>
	)
}

async function loadSessionMessages(
	sessionId: string,
): Promise<{ messages: Message[]; reactions: Record<number, ReactionType> }> {
	const [messages, reactions] = await Promise.all([
		clara.sessions.messages(sessionId),
		clara.sessions.reactions(sessionId),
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

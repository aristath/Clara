import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Group,
	Loader,
	ScrollArea,
	SegmentedControl,
	Select,
	Slider,
	Stack,
	Text,
	Textarea,
	Title,
	Tooltip,
} from "@mantine/core"
import { notifications } from "@mantine/notifications"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
	Bot,
	Check,
	CircleStop,
	Heart,
	MessageSquarePlus,
	Paperclip,
	Pencil,
	RefreshCw,
	SendHorizontal,
	ThumbsDown,
	ThumbsUp,
	Undo2,
	X,
} from "lucide-react"
import { marked } from "marked"
import { ChangeEvent, FormEvent, KeyboardEvent, useEffect, useMemo, useRef, useState } from "react"
import {
	displayText,
	deviceSettingsFromSettings,
	errorMessage,
	imagePartFromAsset,
	isAbortError,
	messageContentFromTextAndImages,
	normalizeContent,
	parseSegments,
	parseSlashCommand,
	SLASH_COMMANDS,
	textContent,
	type AgentConfig,
	type ChatContextUsage,
	type ChatRunStream,
	type ImagePart,
	type LocalChatMessage,
	type Message,
	type ReactionType,
	type RunMode,
	type SessionRow,
	type SkillRecord,
	type SlashCommandDefinition,
} from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { queryKeys } from "../query-keys"
import { readStoredActiveSessionId, writeStoredActiveSessionId } from "../session-storage"

marked.setOptions({ breaks: true })

const runModes: Array<{ label: string; value: RunMode }> = [
	{ label: "Fast", value: "fast" },
	{ label: "Balanced", value: "balanced" },
	{ label: "Deep", value: "deep" },
]

const TEMPERATURE_KEY = "clara.chatTemperature"
const RUN_MODE_KEY = "clara.chatRunMode"
const CONTEXT_USAGE_KEY = "clara.chatContextUsage"
const DEFAULT_TEMPERATURE = 0.7

type StreamTarget = {
	assistantId: number | null
	clientKey: string
	removeOnEmpty: boolean
}

export function Chat() {
	const queryClient = useQueryClient()
	const [selectedId, setSelectedId] = useState<string | null>(() => readStoredActiveSessionId())
	const [draft, setDraft] = useState("")
	const [messages, setMessages] = useState<LocalChatMessage[]>([])
	const [reactions, setReactions] = useState<Record<number, ReactionType>>({})
	const [editingIndex, setEditingIndex] = useState<number | null>(null)
	const [editContent, setEditContent] = useState("")
	const [runMode, setRunMode] = useState<RunMode>(() => readStoredRunMode())
	const [temperature, setTemperature] = useState(() => readStoredTemperature())
	const [selectedAgentId, setSelectedAgentId] = useState("")
	const [runningSessionId, setRunningSessionId] = useState<string | null>(null)
	const [runId, setRunId] = useState<string | null>(null)
	const [streamError, setStreamError] = useState("")
	const [commandPanel, setCommandPanel] = useState<"help" | "sessions" | "models" | null>(null)
	const [commandBusy, setCommandBusy] = useState(false)
	const [commandStatus, setCommandStatus] = useState<{ kind: "info" | "error"; text: string } | null>(null)
	const [pendingImages, setPendingImages] = useState<ImagePart[]>([])
	const [uploadError, setUploadError] = useState("")
	const [contextUsage, setContextUsage] = useState<ChatContextUsage | null>(null)
	const [contextUsageBySession, setContextUsageBySession] = useState<Record<string, number>>(() => loadContextUsageCache())
	const abortRef = useRef<AbortController | null>(null)
	const viewportRef = useRef<HTMLDivElement>(null)
	const fileInputRef = useRef<HTMLInputElement>(null)
	const activeIdRef = useRef<string | null>(null)
	const runningSessionIdRef = useRef<string | null>(null)
	const reconnectSessionRef = useRef<string | null>(null)

	const sessionsQuery = useQuery({
		queryKey: queryKeys.sessions.list(false),
		queryFn: () => clara.sessions.list(),
		refetchInterval: runningSessionId ? false : 15_000,
	})
	const agentsQuery = useQuery({
		queryKey: queryKeys.agents,
		queryFn: () => clara.agents.list(),
	})
	const settingsQuery = useQuery({
		queryKey: queryKeys.settings,
		queryFn: () => clara.settings.get(),
	})
	const healthQuery = useQuery({
		queryKey: queryKeys.health,
		queryFn: () => clara.health.get(),
	})
	const skillsQuery = useQuery({
		queryKey: queryKeys.skills,
		queryFn: () => clara.skills.list(),
		staleTime: 60_000,
	})

	const sessions = sessionsQuery.data ?? []
	const activeId = selectedId && sessions.some((session) => session.id === selectedId)
		? selectedId
		: sessions[0]?.id ?? null
	const activeSession = sessions.find((session) => session.id === activeId) ?? null
	const isRunning = Boolean(runningSessionId)

	const messagesQuery = useQuery({
		queryKey: queryKeys.sessions.messages(activeId),
		queryFn: () => activeId ? loadSessionMessages(activeId) : Promise.resolve({ messages: [], reactions: {} }),
		enabled: Boolean(activeId),
		staleTime: isRunning ? Infinity : 0,
	})

	const createSession = useMutation({
		mutationFn: () => clara.sessions.create(),
		onSuccess: (session) => {
			queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(false), (current = []) => [session, ...current])
			setSelectedId(session.id)
			setMessages([])
			setReactions({})
			setEditingIndex(null)
			setStreamError("")
			setContextUsage(null)
		},
	})
	const updateSessionAgent = useMutation({
		mutationFn: ({ id, agentId }: { id: string; agentId: string }) =>
			clara.sessions.update(id, { agent_id: agentId || null }),
		onSuccess: (session) => {
			queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(false), (current = []) =>
				current.map((item) => item.id === session.id ? session : item),
			)
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list(false) })
		},
		onError: (error) => notifications.show({
			color: "red",
			title: "Agent update failed",
			message: errorMessage(error),
		}),
	})
	const uploadMutation = useMutation({
		mutationFn: async (files: FileList) => Promise.all(Array.from(files).map(async (file) => (
			imagePartFromAsset(await clara.assets.upload(file), { urlForAsset: clara.assets.url })
		))),
		onSuccess: (images) => {
			setPendingImages((current) => [...current, ...images])
			setUploadError("")
			if (fileInputRef.current) fileInputRef.current.value = ""
		},
		onError: (error) => {
			setUploadError(errorMessage(error))
			if (fileInputRef.current) fileInputRef.current.value = ""
		},
	})
	const saveDefaultModel = useMutation({
		mutationFn: async (model: string) => {
			const settings = settingsQuery.data ?? await clara.settings.get()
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
		onError: (error) => notifications.show({
			color: "red",
			title: "Model switch failed",
			message: errorMessage(error),
		}),
	})
	const isInputBusy = isRunning || commandBusy || uploadMutation.isPending

	useEffect(() => {
		activeIdRef.current = activeId
		writeStoredActiveSessionId(activeId)
	}, [activeId])

	useEffect(() => {
		runningSessionIdRef.current = runningSessionId
	}, [runningSessionId])

	useEffect(() => {
		window.localStorage.setItem(TEMPERATURE_KEY, String(temperature))
	}, [temperature])

	useEffect(() => {
		window.localStorage.setItem(RUN_MODE_KEY, runMode)
	}, [runMode])

	useEffect(() => {
		if (!activeId) {
			setMessages([])
			setReactions({})
			setEditingIndex(null)
			return
		}
		if (!messagesQuery.data || runningSessionId === activeId) return
		setMessages(messagesQuery.data.messages.map(messageFromRow))
		setReactions(messagesQuery.data.reactions)
		setEditingIndex(null)
		setStreamError("")
		setContextUsage(null)
		if (!runningSessionId) void reconnectActiveRun(activeId)
	}, [activeId, messagesQuery.data, runningSessionId])

	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState !== "visible") return
			const sessionId = activeIdRef.current
			if (!sessionId || runningSessionIdRef.current) return
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list(false) })
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(sessionId) })
			void reconnectActiveRun(sessionId)
		}

		window.addEventListener("focus", refresh)
		document.addEventListener("visibilitychange", refresh)
		return () => {
			window.removeEventListener("focus", refresh)
			document.removeEventListener("visibilitychange", refresh)
		}
	}, [queryClient])

	useEffect(() => {
		setSelectedAgentId(activeSession?.agent_id ?? "")
	}, [activeSession?.agent_id, activeSession?.id])

	useEffect(() => {
		const viewport = viewportRef.current
		if (!viewport) return
		viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" })
	}, [messages, runningSessionId])

	useEffect(() => {
		return () => abortRef.current?.abort()
	}, [])

	const activeAgent = useMemo(
		() => (agentsQuery.data ?? []).find((agent) => agent.id === selectedAgentId) ?? null,
		[agentsQuery.data, selectedAgentId],
	)
	const defaultModel = settingsQuery.data?.defaultModel ?? ""
	const modelOptions = useMemo(() => {
		const models = healthQuery.data?.llm?.models ?? []
		const byName = new Set([defaultModel, ...models].filter(Boolean))
		return [...byName]
	}, [defaultModel, healthQuery.data?.llm?.models])
	const modelSelectOptions = useMemo(
		() => modelOptions.map((model) => ({ value: model, label: model })),
		[modelOptions],
	)
	const modelContextWindow = useMemo(() => {
		if (!defaultModel) return settingsQuery.data?.contextSize && settingsQuery.data.contextSize > 0 ? settingsQuery.data.contextSize : null
		const modelContext = healthQuery.data?.llm?.modelContexts?.[defaultModel]
		return modelContext ?? (settingsQuery.data?.contextSize && settingsQuery.data.contextSize > 0 ? settingsQuery.data.contextSize : null)
	}, [defaultModel, healthQuery.data?.llm?.modelContexts, settingsQuery.data?.contextSize])
	const agentOptions = useMemo(() => {
		const agents = agentsQuery.data ?? []
		return [
			{ value: "", label: "Default agent" },
			...agents.map((agent) => ({ value: agent.id, label: agentLabel(agent) })),
		]
	}, [agentsQuery.data])
	const enabledSkills = useMemo(
		() => (skillsQuery.data ?? []).filter((skill) => skill.disabled !== true).sort((a, b) => a.id.localeCompare(b.id)),
		[skillsQuery.data],
	)
	const slashDraft = draft.trimStart().startsWith("/") ? draft.trimStart() : ""
	const slashItems = useMemo(() => [
		...SLASH_COMMANDS.map((command) => ({ kind: "command" as const, ...command })),
		...enabledSkills.map((skill) => ({
			kind: "skill" as const,
			name: skill.id,
			usage: `/${skill.id} <request>`,
			description: skill.description || skill.name,
			skill,
		})),
	], [enabledSkills])
	const slashSuggestions = useMemo(() => {
		if (!slashDraft || commandPanel) return []
		const query = slashDraft.slice(1).split(/\s+/, 1)[0].toLowerCase()
		return slashItems.filter((item) => item.name.toLowerCase().startsWith(query))
		}, [commandPanel, slashDraft, slashItems])
		const contextUsedTokens = contextUsage?.totalTokens ?? (activeId ? contextUsageBySession[activeId] ?? null : null)
		const contextPercent = contextUsedTokens !== null && modelContextWindow
			? Math.round((contextUsedTokens / modelContextWindow) * 100)
			: null
		const renderedMessages = messages
			.map((message, index) => ({ message, index }))
			.filter(({ message, index }) => {
				const streaming = isMessageStreaming(message, index, messages.length, isRunning)
				return streaming || hasMessageBody(message)
			})

		if (sessionsQuery.isLoading) return <LoadingPane label="Loading chat" />
		if (sessionsQuery.isError) return <ErrorPane error={sessionsQuery.error} onRetry={() => void sessionsQuery.refetch()} />

	async function ensureSession(): Promise<string> {
		if (activeId) {
			const agentId = selectedAgentId
			if ((activeSession?.agent_id ?? "") !== agentId) {
				await updateSessionAgent.mutateAsync({ id: activeId, agentId })
			}
			return activeId
		}
		const session = await createSession.mutateAsync()
		if (selectedAgentId) {
			await updateSessionAgent.mutateAsync({ id: session.id, agentId: selectedAgentId })
		}
		return session.id
	}

	function selectAgent(value: string | null) {
		const agentId = value ?? ""
		setSelectedAgentId(agentId)
		if (activeId) updateSessionAgent.mutate({ id: activeId, agentId })
	}

	async function sendMessage() {
		const text = draft.trim()
		if ((!text && pendingImages.length === 0) || isInputBusy) return
		if (text.startsWith("/") && pendingImages.length === 0) {
			const handled = await runSlashCommand(text)
			if (handled) return
		}

		await sendChatMessage(text)
	}

	async function sendChatMessage(
		text: string,
		skillId?: string,
		imageOverride?: ImagePart[],
		existingOverride?: LocalChatMessage[],
	) {
		const images = imageOverride ?? pendingImages
		if ((!text && images.length === 0) || isInputBusy) return

		const targetSessionId = await ensureSession()
		const existingMessages = existingOverride ?? (activeIdRef.current === targetSessionId ? messages : [])
		const content = messageContentFromTextAndImages(text, images)
		const keySeed = `${Date.now()}-${Math.random().toString(36).slice(2)}`
		const userKey = `user-${keySeed}`
		const assistantKey = `assistant-${keySeed}`
		const userMessage: LocalChatMessage = { role: "user", content, clientKey: userKey }
		const assistantMessage: LocalChatMessage = { role: "assistant", content: textContent(""), clientKey: assistantKey }

		setDraft("")
		setCommandPanel(null)
		setCommandStatus(null)
		setPendingImages([])
		setUploadError("")
		setEditingIndex(null)
		setStreamError("")
		setContextUsage(null)
		setMessages([...existingMessages, userMessage, assistantMessage])

		const controller = new AbortController()
		abortRef.current = controller
		runningSessionIdRef.current = targetSessionId
		setRunningSessionId(targetSessionId)
		setRunId(null)

		try {
			const persistedUser = await clara.sessions.appendMessage(targetSessionId, "user", content)
			const persistedUserMessage = { ...userMessage, id: persistedUser.id }
			updateMessageByKey(userKey, persistedUserMessage)

			const run = await clara.chat.start({
				messages: [...existingMessages, persistedUserMessage],
				sessionId: targetSessionId,
				temperature,
				mode: runMode,
				agentId: selectedAgentId || null,
				skillId,
			}, controller.signal)
			setRunId(run.runId)
			await consumeChatRun(targetSessionId, run, controller, {
				assistantId: run.assistantMessageId,
				clientKey: assistantKey,
				removeOnEmpty: true,
			})
		} catch (error) {
			if (!isAbortError(error)) {
				const message = error instanceof Error ? error.message : String(error)
				setStreamError(message)
				updateMessageByKey(assistantKey, {
					...assistantMessage,
					content: textContent(`Error: ${message}`),
				})
				notifications.show({ color: "red", title: "Chat failed", message })
			}
		} finally {
			if (abortRef.current === controller) abortRef.current = null
			if (runningSessionIdRef.current === targetSessionId) runningSessionIdRef.current = null
			setRunningSessionId(null)
			setRunId(null)
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list(false) }),
				queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(targetSessionId) }),
				queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
			])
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
			await sendChatMessage(text, skill.id)
			return true
		}

		setCommandBusy(true)
		try {
			switch (parsed.name) {
				case "new": {
					await createSession.mutateAsync()
					setDraft("")
					setCommandStatus({ kind: "info", text: "New chat created." })
					return true
				}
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
		setMessages([])
		setReactions({})
		setPendingImages([])
		setEditingIndex(null)
		clearContextUsageForSession(activeId)
		setCommandStatus({ kind: "info", text: "Chat cleared." })
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(activeId) }),
			queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list(false) }),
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
		setMessages(loaded.messages.map(messageFromRow))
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
		return modelOptions.find((item) => item === wanted)
			?? modelOptions.find((item) => item.toLowerCase() === wanted.toLowerCase())
			?? null
	}

	function selectSession(id: string) {
		setSelectedId(id)
		writeStoredActiveSessionId(id)
		setDraft("")
		setCommandPanel(null)
		setCommandStatus({ kind: "info", text: "Session selected." })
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

	function uploadFiles(event: ChangeEvent<HTMLInputElement>) {
		const files = event.currentTarget.files
		if (!files || files.length === 0) return
		uploadMutation.mutate(files)
	}

	function startEdit(index: number) {
		if (isRunning) return
		const message = messages[index]
		if (!message || message.role !== "user") return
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
		await clara.sessions.replaceMessages(activeId, truncated.map((message) => ({
			role: message.role,
			content: normalizeContent(message.content),
		})))
		const loaded = await loadSessionMessages(activeId)
		const nextMessages = loaded.messages.map(messageFromRow)
		setMessages(nextMessages)
		setReactions(loaded.reactions)
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(activeId) })
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list(false) })
		return nextMessages
	}

	async function revertHere(index: number) {
		if (isRunning) return
		await truncateAt(index)
		cancelEdit()
	}

	async function saveEdit() {
		if (editingIndex === null || isRunning) return
		const original = messages[editingIndex]
		if (!original) return
		const text = editContent.trim()
		const images = normalizeContent(original.content).parts.filter((part): part is ImagePart => part.type === "image")
		if (!text && images.length === 0) return
		const truncated = await truncateAt(editingIndex)
		cancelEdit()
		if (truncated) await sendChatMessage(text, undefined, images, truncated)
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
		abortRef.current?.abort()
		await clara.chat.stop(runningSessionId, runId)
		runningSessionIdRef.current = null
		setRunningSessionId(null)
		setRunId(null)
	}

	async function reconnectActiveRun(sessionId: string) {
		if (runningSessionIdRef.current || reconnectSessionRef.current === sessionId) return
		const controller = new AbortController()
		reconnectSessionRef.current = sessionId
		abortRef.current = controller

		try {
			const run = await clara.chat.reconnect(sessionId, controller.signal)
			if (!run || controller.signal.aborted || activeIdRef.current !== sessionId) return
			const target = prepareReconnectAssistant(run)
			runningSessionIdRef.current = sessionId
			setRunningSessionId(sessionId)
			setRunId(run.runId)
			setStreamError("")
			setContextUsage(null)
			await consumeChatRun(sessionId, run, controller, target)
		} catch (error) {
			if (!isAbortError(error)) {
				console.error("Chat reconnect failed:", error)
			}
		} finally {
			if (abortRef.current === controller) abortRef.current = null
			if (runningSessionIdRef.current === sessionId) runningSessionIdRef.current = null
			if (reconnectSessionRef.current === sessionId) reconnectSessionRef.current = null
			if (activeIdRef.current === sessionId) {
				setRunningSessionId(null)
				setRunId(null)
			}
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list(false) }),
				queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(sessionId) }),
				queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
			])
		}
	}

		function prepareReconnectAssistant(run: ChatRunStream): StreamTarget {
			const clientKey = `reconnect-${run.runId ?? run.assistantMessageId ?? Date.now()}`
			let removeOnEmpty = true
			setMessages((current) => {
				if (run.assistantMessageId !== null) {
					const existingIndex = current.findIndex((message) => message.id === run.assistantMessageId)
					if (existingIndex >= 0) {
						removeOnEmpty = !hasMessageBody(current[existingIndex])
						return current.map((message, index) => index === existingIndex
							? { ...message, clientKey: message.clientKey ?? clientKey }
							: message)
					}
				}
				return [...current, {
					role: "assistant",
					id: run.assistantMessageId ?? undefined,
					clientKey,
					content: textContent(""),
				}]
			})
			return { assistantId: run.assistantMessageId, clientKey, removeOnEmpty }
		}

	async function consumeChatRun(
		sessionId: string,
		run: ChatRunStream,
		controller: AbortController,
		target: StreamTarget,
	) {
		const result = await clara.chat.readStream(run.body, {
			isActive: () => !controller.signal.aborted && activeIdRef.current === sessionId,
			onVisibleText: (visibleText) => {
				if (activeIdRef.current === sessionId) updateStreamTarget(target, visibleText)
			},
			onContextUsage: (usage) => {
				if (activeIdRef.current === sessionId) rememberContextUsage(sessionId, usage)
			},
		})
		if (controller.signal.aborted || activeIdRef.current !== sessionId) return

		if (result.type === "compact") {
			await replaceCompactedMessages(sessionId, result.payload)
			notifyBrowser("Clara compacted", "Context was compacted.")
			} else if (result.type === "error") {
				setStreamError(result.error)
				if (target.removeOnEmpty && !result.visibleText.trim()) removeStreamTarget(target)
				notifications.show({ color: "red", title: "Chat failed", message: result.error })
				notifyBrowser("Clara failed", result.error)
			} else if (result.type === "empty") {
				if (target.removeOnEmpty) removeStreamTarget(target)
			} else {
				if (target.removeOnEmpty && !result.text.trim()) {
					removeStreamTarget(target)
				} else {
					updateStreamTarget(target, result.text)
					notifyBrowser("Clara finished", result.text.trim().slice(0, 120) || "Reply completed.")
				}
			}
		}

	function updateMessageByKey(key: string, next: LocalChatMessage) {
		setMessages((current) => current.map((message) => message.clientKey === key ? next : message))
	}

	function removeMessageByKey(key: string) {
		setMessages((current) => current.filter((message) => message.clientKey !== key))
	}

	function updateStreamTarget(target: StreamTarget, visibleText: string) {
		setMessages((current) => current.map((message) => {
			if (target.assistantId !== null && message.id === target.assistantId) {
				return { ...message, content: textContent(visibleText) }
			}
			if (message.clientKey === target.clientKey) {
				return {
					...message,
					id: target.assistantId ?? message.id,
					content: textContent(visibleText),
				}
			}
			return message
		}))
	}

	function removeStreamTarget(target: StreamTarget) {
		setMessages((current) => current.filter((message) => {
			if (target.assistantId !== null && message.id === target.assistantId) return false
			return message.clientKey !== target.clientKey
		}))
	}

	async function replaceCompactedMessages(sessionId: string, payload: string) {
		const compacted = JSON.parse(atob(payload)) as Array<{ role: "user" | "assistant"; content: unknown }>
		await clara.sessions.replaceMessages(sessionId, compacted.map((message) => ({
			role: message.role,
			content: normalizeContent(message.content),
		})))
		await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(sessionId) })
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

	function handleSubmit(event: FormEvent) {
		event.preventDefault()
		void sendMessage()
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

	return (
		<Stack gap="md" className="chat-shell">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Chat</Title>
					<Text c="dimmed" size="sm">
						{activeSession ? activeSession.name : "No active session"}
					</Text>
				</div>
				<Group gap="xs">
					<Button
						leftSection={<MessageSquarePlus size={15} />}
						onClick={() => createSession.mutate()}
						loading={createSession.isPending}
						variant="light"
					>
						New
					</Button>
					<Tooltip label="Refresh sessions">
						<ActionIcon
							aria-label="Refresh sessions"
							onClick={() => void sessionsQuery.refetch()}
							variant="light"
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			<div className="chat-layout">
				<Card className="panel chat-session-panel">
					<Group justify="space-between" mb="sm">
						<Text size="xs" tt="uppercase" fw={800} c="dimmed">Sessions</Text>
						<Badge variant="light">{sessions.length}</Badge>
					</Group>
					<ScrollArea h="100%">
						<Stack gap="xs">
							{sessions.map((session) => (
								<SessionButton
									key={session.id}
									session={session}
									active={session.id === activeId}
									disabled={isRunning}
									onClick={() => setSelectedId(session.id)}
								/>
							))}
							{sessions.length === 0 ? <EmptySessions /> : null}
						</Stack>
					</ScrollArea>
				</Card>

				<Card className="panel chat-main-panel">
					<Group className="chat-toolbar" justify="space-between" align="center">
						<Group gap="xs" className="chat-controls">
							<Badge color={runningSessionId ? "orange" : "teal"} variant="light">
								{runningSessionId ? "running" : "ready"}
							</Badge>
							{contextUsedTokens !== null ? (
								<Badge
									variant="outline"
									color={contextPercent !== null && contextPercent >= 95 ? "red" : contextPercent !== null && contextPercent >= 80 ? "yellow" : "gray"}
								>
									{contextPercent === null ? contextUsedTokens.toLocaleString() : `${contextPercent}%`} context
								</Badge>
							) : null}
							{messagesQuery.isFetching && !isRunning ? <Loader size={14} /> : null}
						</Group>
						<Group gap="xs">
							<Select
								aria-label="Default model"
								data={modelSelectOptions}
								value={defaultModel || null}
								onChange={(value) => {
									if (value) selectModelFromUi(value)
								}}
								size="xs"
								w={250}
								searchable
								disabled={isInputBusy || settingsQuery.isLoading || healthQuery.isLoading || saveDefaultModel.isPending}
							/>
								<Select
									aria-label="Agent"
									data={agentOptions}
									value={selectedAgentId}
									onChange={selectAgent}
									leftSection={<Bot size={14} />}
									size="xs"
									w={210}
									disabled={isInputBusy || agentsQuery.isLoading || updateSessionAgent.isPending}
								/>
							<Group gap={6} wrap="nowrap" className="temperature-control">
								<Text size="xs" c="dimmed">Temp</Text>
								<Slider
									aria-label="Temperature"
									value={temperature}
									onChange={setTemperature}
									min={0}
									max={2}
									step={0.05}
									w={110}
									size="xs"
									disabled={isInputBusy}
								/>
								<Text size="xs" className="mono-value">{temperature.toFixed(2)}</Text>
							</Group>
							<SegmentedControl
								data={runModes}
								value={runMode}
								onChange={(value) => setRunMode(value as RunMode)}
								size="xs"
								disabled={isInputBusy}
							/>
						</Group>
					</Group>

						<ScrollArea className="chat-message-scroll" viewportRef={viewportRef}>
							<Stack gap="sm" p="md">
								{messagesQuery.isLoading ? <LoadingPane label="Loading messages" /> : null}
								{renderedMessages.map(({ message, index }) => (
									<ChatMessageRow
										key={message.id ? `server-${message.id}` : message.clientKey ?? `local-${index}`}
										message={message}
										streaming={isMessageStreaming(message, index, messages.length, isRunning)}
										editing={editingIndex === index}
										editable={message.role === "user" && !isRunning && editingIndex === null}
										editContent={editContent}
										reaction={message.id ? reactions[message.id] : undefined}
										onEditContentChange={setEditContent}
									onStartEdit={() => startEdit(index)}
									onSaveEdit={() => void saveEdit()}
									onRevert={() => void revertHere(index)}
										onCancelEdit={cancelEdit}
										onReact={(type) => {
											if (message.id) void react(message.id, type)
										}}
									/>
								))}
								{renderedMessages.length === 0 && !messagesQuery.isLoading ? <EmptyChat /> : null}
								{streamError ? <Text c="red" size="sm" className="pre-wrap">{streamError}</Text> : null}
							</Stack>
						</ScrollArea>

					{commandPanel || slashSuggestions.length > 0 ? (
						<SlashPanel
							mode={commandPanel}
							items={slashSuggestions.length > 0 ? slashSuggestions : slashItems}
							sessions={sessions}
							activeSessionId={activeId}
							models={modelOptions}
							defaultModel={defaultModel}
							onClose={() => setCommandPanel(null)}
							onFill={fillSlashCommand}
							onSelectSession={selectSession}
							onSelectModel={selectModelFromUi}
						/>
					) : null}

					{commandStatus || commandBusy ? (
						<Text size="sm" className={commandStatus?.kind === "error" ? "command-status error" : "command-status"}>
							{commandBusy ? "Working..." : commandStatus?.text}
						</Text>
					) : null}

					{pendingImages.length > 0 || uploadError ? (
						<Group gap="xs" className="pending-images">
							{pendingImages.map((image, index) => (
								<div className="pending-image" key={`${image.assetId}-${index}`}>
									<img src={image.url ?? clara.assets.url(image.assetId)} alt={image.filename} />
									<ActionIcon
										aria-label="Remove image"
										size="xs"
										color="red"
										className="remove-image"
										onClick={() => setPendingImages((current) => current.filter((_, itemIndex) => itemIndex !== index))}
									>
										<X size={12} />
									</ActionIcon>
								</div>
							))}
							{uploadError ? <Text c="red" size="sm">{uploadError}</Text> : null}
						</Group>
					) : null}

					<form className="chat-composer" onSubmit={handleSubmit}>
						<input
							ref={fileInputRef}
							className="hidden-input"
								type="file"
								accept="image/*"
								capture="environment"
								multiple
								onChange={uploadFiles}
							disabled={isInputBusy}
						/>
						<Textarea
							aria-label="Message"
							placeholder={activeSession ? "Message Clara or /help" : "Create a session to start"}
							value={draft}
							onChange={(event) => setDraft(event.currentTarget.value)}
							onKeyDown={handleKeyDown}
							autosize
							minRows={2}
							maxRows={8}
							disabled={commandBusy || uploadMutation.isPending || createSession.isPending}
						/>
						<Group justify="space-between" mt="xs">
							<Group gap="xs">
								<Tooltip label="Attach image">
									<ActionIcon
										aria-label="Attach image"
										variant="light"
										onClick={() => fileInputRef.current?.click()}
										disabled={isInputBusy}
										loading={uploadMutation.isPending}
									>
										<Paperclip size={15} />
									</ActionIcon>
								</Tooltip>
								<Text size="xs" c="dimmed">
									{activeAgent ? activeAgent.name : "Default runtime agent"}
								</Text>
							</Group>
							{isRunning ? (
								<Button color="red" variant="light" leftSection={<CircleStop size={15} />} onClick={() => void stopMessage()}>
									Stop
								</Button>
							) : (
								<Button type="submit" leftSection={<SendHorizontal size={15} />} disabled={!draft.trim() && pendingImages.length === 0}>
									Send
								</Button>
							)}
						</Group>
					</form>
				</Card>
			</div>
		</Stack>
	)
}

type SlashItem =
	| SlashCommandDefinition & { kind: "command" }
	| { kind: "skill"; name: string; usage: string; description: string; skill: SkillRecord }

function SlashPanel({
	mode,
	items,
	sessions,
	activeSessionId,
	models,
	defaultModel,
	onClose,
	onFill,
	onSelectSession,
	onSelectModel,
}: {
	mode: "help" | "sessions" | "models" | null
	items: SlashItem[]
	sessions: SessionRow[]
	activeSessionId: string | null
	models: string[]
	defaultModel: string
	onClose: () => void
	onFill: (item: SlashItem) => void
	onSelectSession: (id: string) => void
	onSelectModel: (model: string) => void
}) {
	if (mode === "sessions") {
		return (
			<div className="slash-panel">
				<SlashPanelHeader title="Sessions" onClose={onClose} />
				<Stack gap={0}>
					{sessions.map((session) => (
						<button
							key={session.id}
							className={session.id === activeSessionId ? "slash-row selected" : "slash-row"}
							type="button"
							onClick={() => onSelectSession(session.id)}
						>
							<Text size="sm" fw={700} lineClamp={1}>{session.name}</Text>
							<Text size="xs" c="dimmed" lineClamp={1}>{session.latest_message ?? "empty"}</Text>
						</button>
					))}
				</Stack>
			</div>
		)
	}

	if (mode === "models") {
		return (
			<div className="slash-panel">
				<SlashPanelHeader title="Models" onClose={onClose} />
				<Stack gap={0}>
					{models.length === 0 ? <Text c="dimmed" size="sm" p="sm">No models reported by the configured endpoint.</Text> : null}
					{models.map((model) => (
						<button
							key={model}
							className={model === defaultModel ? "slash-row selected" : "slash-row"}
							type="button"
							onClick={() => onSelectModel(model)}
						>
							<Text size="sm" fw={700} lineClamp={1}>{model}</Text>
							<Text size="xs" c="dimmed">{model === defaultModel ? "active" : "available"}</Text>
						</button>
					))}
				</Stack>
			</div>
		)
	}

	return (
		<div className="slash-panel">
			<SlashPanelHeader title={mode === "help" ? "Slash Commands" : "Commands"} onClose={onClose} />
			<Stack gap={0}>
				{items.map((item) => (
					<button key={`${item.kind}-${item.name}`} className="slash-row" type="button" onClick={() => onFill(item)}>
						<Text size="sm" fw={700} className="mono-value" lineClamp={1}>{item.usage}</Text>
						<Text size="xs" c="dimmed" lineClamp={1}>{item.description}</Text>
					</button>
				))}
			</Stack>
		</div>
	)
}

function SlashPanelHeader({ title, onClose }: { title: string; onClose: () => void }) {
	return (
		<Group justify="space-between" className="slash-panel-head">
			<Text size="xs" tt="uppercase" fw={800} c="dimmed">{title}</Text>
			<ActionIcon aria-label="Close commands" size="sm" variant="subtle" onClick={onClose}>
				<X size={14} />
			</ActionIcon>
		</Group>
	)
}

function SessionButton({
	session,
	active,
	disabled,
	onClick,
}: {
	session: SessionRow
	active: boolean
	disabled: boolean
	onClick: () => void
}) {
	return (
		<button className={active ? "list-row active" : "list-row"} onClick={onClick} type="button" disabled={disabled}>
			<Group justify="space-between" wrap="nowrap">
				<div>
					<Text size="sm" fw={700} lineClamp={1}>{session.name}</Text>
					<Text size="xs" c="dimmed" lineClamp={1}>{session.latest_message ?? "empty"}</Text>
				</div>
				<Badge variant="light" color={session.agent_id ? "teal" : "gray"}>{session.agent_id ?? "base"}</Badge>
			</Group>
		</button>
	)
}

function ChatMessageRow({
	message,
	streaming,
	editing,
	editable,
	editContent,
	reaction,
	onEditContentChange,
	onStartEdit,
	onSaveEdit,
	onRevert,
	onCancelEdit,
	onReact,
}: {
	message: LocalChatMessage
	streaming: boolean
	editing: boolean
	editable: boolean
	editContent: string
	reaction?: ReactionType
	onEditContentChange: (value: string) => void
	onStartEdit: () => void
	onSaveEdit: () => void
	onRevert: () => void
	onCancelEdit: () => void
	onReact: (type: ReactionType) => void
}) {
	const content = useMemo(() => normalizeContent(message.content), [message.content])
	const text = useMemo(() => displayText(content), [content])
	const images = content.parts.filter((part): part is ImagePart => part.type === "image")

	if (message.role === "user" && editing) {
		return (
			<div className="chat-message user editing">
				<Textarea
					aria-label="Edit message"
					value={editContent}
					onChange={(event) => onEditContentChange(event.currentTarget.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
							event.preventDefault()
							onSaveEdit()
						}
						if (event.key === "Escape") onCancelEdit()
					}}
					autosize
					minRows={3}
				/>
				{images.length > 0 ? <MessageImages images={images} /> : null}
				<Group gap="xs">
					<Button size="xs" leftSection={<Check size={14} />} onClick={onSaveEdit}>Resend</Button>
					<Button size="xs" variant="light" leftSection={<Undo2 size={14} />} onClick={onRevert}>Revert</Button>
					<Button size="xs" variant="subtle" onClick={onCancelEdit}>Cancel</Button>
				</Group>
			</div>
		)
	}

	return (
			<div className={`chat-message ${message.role}${editable ? " editable" : ""}`}>
				{streaming || editable ? (
					<Group gap="xs" mb={5}>
						{streaming ? <Badge size="xs" color="teal">{roleLabel(message.role)}</Badge> : null}
						{streaming ? <Loader size={12} /> : null}
						{editable ? (
							<Tooltip label="Edit and resend">
								<ActionIcon aria-label="Edit and resend" size="xs" variant="subtle" onClick={onStartEdit}>
									<Pencil size={13} />
								</ActionIcon>
							</Tooltip>
						) : null}
					</Group>
			) : null}
			<div
				onClick={editable ? onStartEdit : undefined}
				onKeyDown={editable ? (event) => {
					if (event.key === "Enter") onStartEdit()
				} : undefined}
				role={editable ? "button" : undefined}
				tabIndex={editable ? 0 : undefined}
				className="chat-message-content"
			>
				{text ? <MarkdownSegments text={text} streaming={streaming} /> : null}
				{images.length > 0 ? <MessageImages images={images} /> : null}
			</div>
			{message.role !== "assistant" && !text && images.length === 0 && !streaming ? <Text size="sm">(empty)</Text> : null}
			{message.role === "assistant" && message.id && !streaming ? (
				<Group gap={4} className="reaction-row">
					<ReactionButton type="heart" active={reaction === "heart"} onClick={onReact} />
					<ReactionButton type="thumbs_up" active={reaction === "thumbs_up"} onClick={onReact} />
					<ReactionButton type="thumbs_down" active={reaction === "thumbs_down"} onClick={onReact} />
				</Group>
			) : null}
		</div>
	)
}

function MarkdownSegments({ text, streaming }: { text: string; streaming: boolean }) {
	const segments = useMemo(() => parseSegments(text), [text])
	return (
		<div className="markdown-content">
			{segments.map((segment, index) => {
				const html = renderMarkdown(segment.text)
				if (segment.type === "think") {
					return (
						<details key={index} open={streaming}>
							<summary>Thinking</summary>
							<div className="think" dangerouslySetInnerHTML={{ __html: html }} />
						</details>
					)
				}
				if (segment.type === "tool") {
					return <div key={index} className="tool" dangerouslySetInnerHTML={{ __html: html }} />
				}
				return <div key={index} className="text" dangerouslySetInnerHTML={{ __html: html }} />
			})}
		</div>
	)
}

function MessageImages({ images }: { images: ImagePart[] }) {
	return (
		<div className="message-images">
			{images.map((image, index) => (
				<img key={`${image.assetId}-${index}`} src={image.url ?? clara.assets.url(image.assetId)} alt={image.filename} />
			))}
		</div>
	)
}

function ReactionButton({ type, active, onClick }: { type: ReactionType; active: boolean; onClick: (type: ReactionType) => void }) {
	const Icon = type === "heart" ? Heart : type === "thumbs_up" ? ThumbsUp : ThumbsDown
	const label = type.replace("_", " ")
	return (
		<Tooltip label={label}>
			<ActionIcon
				aria-label={label}
				size="sm"
				variant={active ? "light" : "subtle"}
				color={active ? "teal" : "gray"}
				onClick={() => onClick(type)}
			>
				<Icon size={14} />
			</ActionIcon>
		</Tooltip>
	)
}

function EmptyChat() {
	return (
		<div className="empty-state">
			<Text fw={800}>No messages</Text>
			<Text c="dimmed" size="sm">Start a session from here and the server-backed chat stream will appear in this pane.</Text>
		</div>
	)
}

function EmptySessions() {
	return (
		<div className="empty-state compact">
			<Text fw={800}>No sessions</Text>
			<Text c="dimmed" size="sm">Create one to begin chatting.</Text>
		</div>
	)
}

function messageFromRow(message: Message): LocalChatMessage {
	return {
		id: message.id,
		role: message.role,
		content: normalizeContent(message.content),
	}
}

function isMessageStreaming(message: LocalChatMessage, index: number, count: number, isRunning: boolean): boolean {
	return isRunning && index === count - 1 && message.role === "assistant"
}

function hasMessageBody(message: LocalChatMessage): boolean {
	const content = normalizeContent(message.content)
	return content.parts.some((part) => part.type === "image" || textContentFromPart(part).trim().length > 0)
}

function textContentFromPart(part: ReturnType<typeof normalizeContent>["parts"][number]): string {
	return part.type === "text" ? part.text : ""
}

function roleLabel(role: LocalChatMessage["role"]): string {
	return role === "assistant" ? "Clara" : "You"
}

async function loadSessionMessages(sessionId: string): Promise<{ messages: Message[]; reactions: Record<number, ReactionType> }> {
	const [messages, reactions] = await Promise.all([
		clara.sessions.messages(sessionId),
		clara.sessions.reactions(sessionId),
	])
	return { messages, reactions }
}

function renderMarkdown(text: string): string {
	return marked.parse(text) as string
}

function readStoredTemperature(): number {
	if (typeof window === "undefined") return DEFAULT_TEMPERATURE
	const stored = Number(window.localStorage.getItem(TEMPERATURE_KEY))
	return Number.isFinite(stored) && stored >= 0 && stored <= 2 ? stored : DEFAULT_TEMPERATURE
}

function readStoredRunMode(): RunMode {
	if (typeof window === "undefined") return "balanced"
	const stored = window.localStorage.getItem(RUN_MODE_KEY)
	return stored === "fast" || stored === "deep" ? stored : "balanced"
}

function loadContextUsageCache(): Record<string, number> {
	if (typeof window === "undefined") return {}
	try {
		const parsed = JSON.parse(window.localStorage.getItem(CONTEXT_USAGE_KEY) ?? "{}") as Record<string, unknown>
		return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => (
			typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0
		)))
	} catch {
		return {}
	}
}

function saveContextUsageCache(cache: Record<string, number>) {
	if (typeof window === "undefined") return
	window.localStorage.setItem(CONTEXT_USAGE_KEY, JSON.stringify(cache))
}

function agentLabel(agent: AgentConfig): string {
	return agent.name === agent.id ? agent.name : `${agent.name} (${agent.id})`
}

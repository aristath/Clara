<script lang="ts">
	import { onMount, tick } from "svelte"
	import ChatMessage from "$lib/components/chat/ChatMessage.svelte"
	import { assistantContentFromText, setTextPart } from "$lib/chat-content"
	import { clearChatSegmentCache, type LocalChatMessage, type ReactionType } from "$lib/chat-view"
	import {
		loadMessagesAndReactions,
		readChatStream,
		reconnectChatRun,
		startChatRun,
		stopChatRun,
		toggleMessageReaction,
		uploadImageFiles,
		type ChatContextUsage,
	} from "$lib/chat-client"
	import { errorMessage, isAbortError } from "$lib/errors"
	import { sessionStore, type SessionRow } from "$lib/store/session"
	import { clientId } from "$lib/client-id"
	import { normalizeRunMode, type RunMode } from "$lib/run-mode"
	import {
		SLASH_COMMANDS,
		isSlashCommandName,
		parseSlashCommand,
		type SlashCommandDefinition,
	} from "$lib/slash-commands"
	import {
		contentText,
		textContent,
		type ImagePart,
		type MessageContent,
	} from "$lib/types/chat"

	let {
		active = true,
		contextWindow = null,
		models = [],
		defaultModel = "",
		onModelChange,
	} = $props<{
		active?: boolean
		contextWindow?: number | null
		models?: string[]
		defaultModel?: string
		onModelChange?: (model: string) => void | Promise<void>
	}>()
	let wasActive = false

	// Clear cache when switching sessions to avoid stale entries
	$effect(() => {
		clearChatSegmentCache()
		void sessionId  // explicit dependency
	})

	const storeSnapshot = $derived($sessionStore as { sessions: SessionRow[]; activeId: string | null })
	const activeId = $derived(storeSnapshot.activeId)
	const sessions = $derived(storeSnapshot.sessions)
	const sessionId = $derived(activeId)
	const agentId = $derived(sessions.find((s) => s.id === activeId)?.agent_id ?? null)

	let messages: LocalChatMessage[] = $state([])
	let reactions = $state<Record<number, ReactionType>>({})
	let input = $state("")
	let streaming = $state(false)
	let streamingIdx = $state(-1)
	let editingIdx = $state<number | null>(null)
	let editContent = $state("")
	let pendingImages: ImagePart[] = $state([])
	let uploading = $state(false)
	let uploadError = $state("")
	let commandPanel = $state<"help" | "sessions" | "models" | null>(null)
	let commandBusy = $state(false)
	let commandStatus = $state<{ kind: "info" | "error"; text: string } | null>(null)
	let skills = $state<SlashSkill[]>([])
	let messagesEl: HTMLElement
	let textareaEl: HTMLTextAreaElement
	let fileInputEl: HTMLInputElement
	let abortController: AbortController | null = null
	let currentRunId: string | null = null
	let scrollRequest = 0
	let contextUsageBySession = $state<Record<string, number>>(loadContextUsageCache())
	const contextUsedTokens = $derived(sessionId ? contextUsageBySession[sessionId] ?? null : null)
	const contextPercent = $derived(
		contextWindow && contextWindow > 0 && contextUsedTokens !== null
			? Math.round((contextUsedTokens / contextWindow) * 100)
			: null,
	)
	const contextTitle = $derived(
		contextWindow && contextWindow > 0
			? contextUsedTokens !== null
				? `${formatTokenCount(contextUsedTokens)} / ${formatTokenCount(contextWindow)} tokens`
				: `${formatTokenCount(contextWindow)} token context`
			: "",
	)
	const slashInput = $derived(input.trimStart().startsWith("/") ? input.trimStart() : "")
	const slashQuery = $derived(slashInput ? slashInput.slice(1).split(/\s+/, 1)[0].toLowerCase() : "")
	const slashItems = $derived([
		...SLASH_COMMANDS.map((command) => ({ kind: "command" as const, name: command.name, usage: command.usage, description: command.description, command })),
		...skills.map((skill) => ({
			kind: "skill" as const,
			name: skill.id,
			usage: `/${skill.id} <request>`,
			description: skill.description || skill.name,
			skill,
		})),
	])
	const commandSuggestions = $derived(
		slashInput && !commandPanel
			? slashItems.filter((item) => item.name.startsWith(slashQuery))
			: [],
	)
	const modelOptions = $derived(defaultModel && !models.includes(defaultModel) ? [defaultModel, ...models] : models)

	interface SlashSkill {
		id: string
		name: string
		description: string
		disabled?: boolean
	}

	type SlashListItem =
		| { kind: "command"; name: string; usage: string; description: string; command: SlashCommandDefinition }
		| { kind: "skill"; name: string; usage: string; description: string; skill: SlashSkill }

	const TEMPERATURE_KEY = "clara.chatTemperature"
	const RUN_MODE_KEY = "clara.chatRunMode"
	const DEFAULT_TEMPERATURE = 0.7
	let temperature = $state(
		typeof localStorage !== "undefined" && localStorage.getItem(TEMPERATURE_KEY) !== null
			? Number(localStorage.getItem(TEMPERATURE_KEY))
			: DEFAULT_TEMPERATURE,
	)
	let runMode = $state<RunMode>(
		typeof localStorage !== "undefined"
			? normalizeRunMode(localStorage.getItem(RUN_MODE_KEY))
			: "balanced",
	)
	$effect(() => {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(TEMPERATURE_KEY, String(temperature))
			localStorage.setItem(RUN_MODE_KEY, runMode)
		}
	})

	onMount(() => {
		void loadSkills()
	})

	async function loadSkills() {
		try {
			const response = await fetch("/api/skills")
			if (!response.ok) return
			const data = await response.json()
			if (!Array.isArray(data)) return
			skills = data
				.filter((skill): skill is SlashSkill => (
					typeof skill?.id === "string"
					&& typeof skill.name === "string"
					&& typeof skill.description === "string"
					&& skill.disabled !== true
				))
				.sort((a, b) => a.id.localeCompare(b.id))
		} catch {
			skills = []
		}
	}

	function stop() {
		if (sessionId) {
			void stopChatRun(sessionId, currentRunId)
		}
		abortController?.abort()
	}

	function notify(title: string, body: string) {
		if (typeof document === "undefined" || document.visibilityState === "visible") return
		if (typeof Notification === "undefined" || Notification.permission !== "granted") return
		new Notification(title, { body })
	}

	async function reloadSessionMessages(id: string, reconnect = true, scrollAfterLoad: boolean | undefined = undefined) {
		const loaded = await loadMessagesAndReactions(id)
		if (id !== activeId) return
		const shouldScroll = scrollAfterLoad ?? hasNewVisibleMessages(loaded.messages)
		messages = loaded.messages
		reactions = loaded.reactions
		if (shouldScroll) await scrollToBottomAfterRender()
		if (reconnect) void reconnectActiveRun(id)
	}

	// Load messages when sessionId changes
	$effect(() => {
		let cancelled = false
		async function load() {
			if (sessionId === null) return
			await reloadSessionMessages(sessionId, !cancelled, true)
		}
		load()
		return () => { cancelled = true }
	})

	$effect(() => {
		if (active && !wasActive) void scrollToBottomAfterRender()
		wasActive = active
	})

	$effect(() => {
		if (typeof window === "undefined" || typeof document === "undefined") return
		const refresh = () => {
			if (document.visibilityState !== "visible") return
			if (!sessionId || streaming) return
			void reloadSessionMessages(sessionId)
		}
		window.addEventListener("focus", refresh)
		document.addEventListener("visibilitychange", refresh)
		return () => {
			window.removeEventListener("focus", refresh)
			document.removeEventListener("visibilitychange", refresh)
		}
	})

	async function send() {
		const text = input.trim()
		if ((!text && pendingImages.length === 0) || !sessionId || sessionId !== activeId || uploading) return
		if (isKnownSlashCommand(text)) {
			await runSlashCommand(text)
			return
		}

		await sendChatMessage(text)
	}

	async function sendChatMessage(text: string, skillId?: string) {
		if ((!text && pendingImages.length === 0) || !sessionId || sessionId !== activeId || uploading) return

		input = ""
		commandPanel = null
		commandStatus = null
		uploadError = ""
		const userContent: MessageContent = {
			version: 1,
			parts: [
				...(text ? [{ type: "text" as const, text }] : []),
				...pendingImages,
			],
		}
		pendingImages = []
		messages = [
			...messages,
			{ role: "user", content: userContent },
			{ role: "assistant", content: textContent(""), clientKey: clientId("assistant") },
		]
		const assistantIdx = messages.length - 1
		streaming = true
		streamingIdx = assistantIdx
		void scrollToBottomAfterRender()

		// Persist user message
		await sessionStore.appendMessage(sessionId, "user", userContent)

		abortController = new AbortController()
		try {
			const run = await startChatRun({
				messages: messages.slice(0, -1),
				sessionId,
				temperature,
				mode: runMode,
				agentId,
				skillId,
			}, abortController.signal)
			currentRunId = run.runId

			// Bail out if user switched sessions
			if (sessionId !== activeId) return

			await consumeChatResponse(run.body, assistantIdx, run.assistantMessageId)
		} catch (err: unknown) {
			if (!isAbortError(err) && sessionId === activeId) {
				setTextPartAt(assistantIdx, `Error: ${errorMessage(err)}`)
			}
		} finally {
			abortController = null
			currentRunId = null
			streaming = false
			streamingIdx = -1
			await tick()
			if (sessionId === activeId) {
				textareaEl?.focus()
			}
		}
	}

	async function runSlashCommand(text: string) {
		if (streaming || commandBusy || !sessionId) return
		if (pendingImages.length > 0) {
			setCommandStatus("Slash commands cannot include attached images.", "error")
			return
		}

		const parsed = parseSlashCommand(text)
		if (!parsed || !parsed.name) {
			await sendChatMessage(text)
			return
		}
		if (!isSlashCommandName(parsed.name)) {
			const skill = skillByCommand(parsed.name)
			if (!skill) {
				await sendChatMessage(text)
				return
			}
			const skillPrompt = parsed.args.join(" ").trim()
			if (!skillPrompt) {
				setCommandStatus(`Add a request after /${skill.id}.`, "error")
				return
			}
			input = ""
			commandPanel = null
			commandStatus = null
			commandBusy = true
			try {
				setCommandStatus(`Using skill: ${skill.name}`)
				await sendChatMessage(text, skill.id)
			} catch (err: unknown) {
				setCommandStatus(errorMessage(err), "error")
			} finally {
				commandBusy = false
				await tick()
				textareaEl?.focus()
			}
			return
		}

		input = ""
		commandPanel = null
		commandStatus = null
		commandBusy = true
		try {
			switch (parsed.name) {
				case "new":
					pendingImages = []
					if (!await sessionStore.create()) throw new Error("Failed to create chat.")
					setCommandStatus("New chat created.")
					break
				case "sessions":
					commandPanel = "sessions"
					break
				case "model":
					if (parsed.args.length === 0) {
						commandPanel = "models"
						break
					}
					await selectModel(parsed.args.join(" "))
					break
				case "clear":
					await clearCurrentChat()
					break
				case "compact":
					await compactCurrentChat()
					break
				case "help":
					commandPanel = "help"
					break
			}
		} catch (err: unknown) {
			setCommandStatus(errorMessage(err), "error")
		} finally {
			commandBusy = false
			await tick()
			textareaEl?.focus()
		}
	}

	async function clearCurrentChat() {
		if (!sessionId) return
		await sessionStore.clearMessages(sessionId)
		messages = []
		reactions = {}
		pendingImages = []
		clearContextUsageForSession(sessionId)
		setCommandStatus("Chat cleared.")
		await scrollToBottomAfterRender()
	}

	async function compactCurrentChat() {
		if (!sessionId) return
		if (messages.length === 0) {
			setCommandStatus("Nothing to compact.")
			return
		}
		setCommandStatus("Compacting chat...")
		const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/compact`, { method: "POST" })
		if (!response.ok) throw new Error(await response.text())
		clearContextUsageForSession(sessionId)
		const loaded = await loadMessagesAndReactions(sessionId)
		if (sessionId !== activeId) return
		messages = loaded.messages
		reactions = loaded.reactions
		setCommandStatus("Chat compacted.")
		await scrollToBottomAfterRender()
	}

	async function selectModel(model: string) {
		const next = modelMatch(model)
		if (!next) throw new Error(`Model not found: ${model}`)
		if (next !== defaultModel) await onModelChange?.(next)
		commandPanel = null
		setCommandStatus(`Model: ${next}`)
	}

	function modelMatch(model: string): string | null {
		const wanted = model.trim()
		if (!wanted) return null
		return modelOptions.find((item: string) => item === wanted)
			?? modelOptions.find((item: string) => item.toLowerCase() === wanted.toLowerCase())
			?? null
	}

	function selectSession(id: string) {
		sessionStore.update((state) => ({ ...state, activeId: id }))
		commandPanel = null
		input = ""
		setCommandStatus("Session selected.")
		void scrollToBottomAfterRender()
	}

	function skillByCommand(name: string): SlashSkill | null {
		return skills.find((skill) => skill.id === name) ?? null
	}

	function isKnownSlashCommand(text: string): boolean {
		const parsed = parseSlashCommand(text)
		if (!parsed?.name) return false
		return isSlashCommandName(parsed.name) || skillByCommand(parsed.name) !== null
	}

	function fillSlashCommand(item: SlashListItem) {
		commandPanel = null
		if (item.kind === "skill") {
			input = `/${item.skill.id} `
		} else {
			input = item.command.name === "model" ? "/model " : `/${item.command.name}`
		}
		void tick().then(() => textareaEl?.focus())
	}

	function setCommandStatus(text: string, kind: "info" | "error" = "info") {
		commandStatus = { kind, text }
	}

	async function reconnectActiveRun(id: string) {
		if (streaming) return
		abortController?.abort()
		abortController = new AbortController()
		try {
			const run = await reconnectChatRun(id, abortController.signal)
			if (id !== activeId) return
			if (!run) return
			currentRunId = run.runId
			if (!currentRunId) return
			const serverAssistantId = run.assistantMessageId
			let assistantIdx = serverAssistantId !== null ? messages.findIndex((m) => m.id === serverAssistantId) : -1
			if (assistantIdx === -1) {
				messages = [...messages, { role: "assistant", content: textContent(""), id: serverAssistantId ?? undefined }]
				assistantIdx = messages.length - 1
			} else {
				replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: textContent("") })
			}
			streaming = true
			streamingIdx = assistantIdx
			await scrollToBottomAfterRender()
			await consumeChatResponse(run.body, assistantIdx, serverAssistantId)
		} catch (err: unknown) {
			if (!isAbortError(err)) console.error("Chat reconnect failed:", err)
		} finally {
			if (id === activeId) {
				abortController = null
				currentRunId = null
				streaming = false
				streamingIdx = -1
			}
		}
	}

	async function consumeChatResponse(body: ReadableStream<Uint8Array>, assistantIdx: number, serverAssistantId: number | null) {
		if (sessionId === null) return
		const streamResult = await readChatStream(body, {
			isActive: () => sessionId === activeId,
			onVisibleText: (text) => {
				setTextPartAt(assistantIdx, text)
			},
			onContextUsage: (usage) => {
				rememberContextUsage(usage)
			},
		})
		if (sessionId !== activeId) return

		if (streamResult.type === "compact") {
			try {
				type CompactedMessage = { role: "user" | "assistant"; content: MessageContent | string }
				const compacted: CompactedMessage[] = JSON.parse(atob(streamResult.payload))
				await sessionStore.replaceMessages(sessionId, compacted)
				// Reload from DB to pick up fresh autoincrement IDs and refreshed reactions.
				const loaded = await loadMessagesAndReactions(sessionId)
				messages = loaded.messages
				reactions = loaded.reactions
				await scrollToBottomAfterRender()
			} catch (e) {
				console.error("Context compaction failed:", e)
				const displayContent = await assistantContentFromText(streamResult.visibleText)
				const current = messages[assistantIdx]
				if (current) replaceMessageAt(assistantIdx, { ...current, content: displayContent, id: serverAssistantId ?? current.id })
				if (serverAssistantId === null) await sessionStore.appendMessage(sessionId, "assistant", displayContent)
			}
		} else if (streamResult.type === "error") {
			if (streamResult.visibleText.trim()) {
				// Persist whatever streamed before the error so the partial reply isn't lost.
				const displayContent = await assistantContentFromText(streamResult.visibleText)
				if (serverAssistantId === null) {
					const assistantMsg = await sessionStore.appendMessage(sessionId, "assistant", displayContent)
					if (messages[assistantIdx]) replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: displayContent, id: assistantMsg?.id })
				} else {
					if (messages[assistantIdx]) replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: displayContent, id: serverAssistantId })
				}
			} else if (serverAssistantId === null) {
				// Nothing usable streamed; remove the empty assistant placeholder.
				messages = messages.slice(0, assistantIdx)
			}
			if (streamResult.error) console.error("Chat stream error:", streamResult.error)
			if (streamResult.error) notify("Clara failed", streamResult.error)
		} else if (streamResult.type === "message") {
			const displayContent = await assistantContentFromText(streamResult.text)
			if (serverAssistantId === null) {
				const assistantMsg = await sessionStore.appendMessage(sessionId, "assistant", displayContent)
				if (messages[assistantIdx]) replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: displayContent, id: assistantMsg?.id })
			} else if (messages[assistantIdx]) {
				replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: displayContent, id: serverAssistantId })
			}
			notify("Clara finished", contentText(displayContent).slice(0, 120) || "Reply completed")
		} else if (serverAssistantId === null) {
			// Empty stream; drop the placeholder.
			messages = messages.slice(0, assistantIdx)
		}
	}

	async function uploadFiles(files: FileList | null) {
		if (!files || files.length === 0) return
		uploading = true
		uploadError = ""
		try {
			pendingImages = [...pendingImages, ...await uploadImageFiles(files)]
		} catch (err: unknown) {
			uploadError = errorMessage(err, "Upload failed")
		} finally {
			uploading = false
			if (fileInputEl) fileInputEl.value = ""
		}
	}

	function removePendingImage(index: number) {
		pendingImages = pendingImages.filter((_, i) => i !== index)
	}

	function setTextPartAt(index: number, text: string) {
		const current = messages[index]
		if (!current) return
		replaceMessageAt(index, { ...current, content: setTextPart(current.content, text) })
	}

	function replaceMessageAt(index: number, message: LocalChatMessage) {
		if (index < 0 || index >= messages.length) return
		messages = messages.map((existing, i) => i === index ? message : existing)
		void scrollToBottomAfterRender()
	}

	function scrollToBottom() {
		if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight
	}

	async function scrollToBottomAfterRender() {
		const request = ++scrollRequest
		await tick()
		if (request !== scrollRequest) return
		scrollToBottom()
		await afterNextFrame()
		if (request === scrollRequest) scrollToBottom()
	}

	function afterNextFrame(): Promise<void> {
		return new Promise((resolve) => {
			if (typeof requestAnimationFrame === "function") {
				requestAnimationFrame(() => resolve())
			} else {
				setTimeout(resolve, 0)
			}
		})
	}

	function hasNewVisibleMessages(loadedMessages: LocalChatMessage[]): boolean {
		if (loadedMessages.length !== messages.length) return true
		return latestMessageSignature(loadedMessages) !== latestMessageSignature(messages)
	}

	function latestMessageSignature(items: LocalChatMessage[]): string {
		const latest = items.at(-1)
		if (!latest) return ""
		return `${latest.id ?? ""}:${latest.role}:${contentText(latest.content)}`
	}

	function startEdit(idx: number) {
		if (streaming) return
		editingIdx = idx
		editContent = contentText(messages[idx].content)
	}

	function cancelEdit() {
		editingIdx = null
		editContent = ""
	}

	async function truncateAt(idx: number): Promise<boolean> {
		if (sessionId === null) return false
		const truncated = messages.slice(0, idx)
		await sessionStore.replaceMessages(
			sessionId,
			truncated.map((m) => ({ role: m.role, content: m.content })),
		)
		// replaceMessages does DELETE+INSERT, so IDs change. Reload so message
		// IDs and reactions stay consistent with the DB.
		const loaded = await loadMessagesAndReactions(sessionId)
		messages = loaded.messages
		reactions = loaded.reactions
		return true
	}

	async function revertHere(idx: number) {
		if (streaming) return
		await truncateAt(idx)
		cancelEdit()
	}

	async function saveEdit() {
		if (editingIdx === null || sessionId === null || streaming) return
		const idx = editingIdx
		const text = editContent.trim()
		// Capture images BEFORE awaiting truncateAt — that call replaces the
		// `messages` array, so messages[idx] would point at a different row.
		const images = messages[idx].content.parts.filter((p): p is ImagePart => p.type === "image")
		if (!text && images.length === 0) return

		const ok = await truncateAt(idx)
		if (!ok) return

		cancelEdit()
		input = text
		pendingImages = images
		await send()
	}

	async function react(messageId: number, type: ReactionType) {
		const current = reactions[messageId]
		const next = await toggleMessageReaction(messageId, current, type)
		if (next === undefined) return
		if (next === null) {
			const updated = { ...reactions }
			delete updated[messageId]
			reactions = updated
		} else {
			reactions = { ...reactions, [messageId]: next }
		}
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === "Escape" && (commandPanel || commandSuggestions.length > 0 || commandStatus)) {
			e.preventDefault()
			commandPanel = null
			commandStatus = null
			if (input.trimStart().startsWith("/")) input = ""
			return
		}
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault()
			send()
		}
	}

	function rememberContextUsage(usage: ChatContextUsage) {
		if (!sessionId) return
		contextUsageBySession = { ...contextUsageBySession, [sessionId]: usage.totalTokens }
		saveContextUsageCache(contextUsageBySession)
	}

	function loadContextUsageCache(): Record<string, number> {
		if (typeof localStorage === "undefined") return {}
		try {
			const parsed = JSON.parse(localStorage.getItem("clara.chatContextUsage") ?? "{}") as Record<string, unknown>
			return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => (
				typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0
			)))
		} catch {
			return {}
		}
	}

	function saveContextUsageCache(cache: Record<string, number>) {
		if (typeof localStorage === "undefined") return
		localStorage.setItem("clara.chatContextUsage", JSON.stringify(cache))
	}

	function clearContextUsageForSession(id: string) {
		const next = { ...contextUsageBySession }
		delete next[id]
		contextUsageBySession = next
		saveContextUsageCache(next)
	}

	function formatTokenCount(value: number): string {
		if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
		if (value >= 10_000) return `${Math.round(value / 1000)}k`
		if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
		return String(value)
	}
</script>

<div class="chat">
	<div class="toolbar">
		<label class="mode">
			<span class="mode-label">mode</span>
			<select bind:value={runMode}>
				<option value="fast">fast</option>
				<option value="balanced">balanced</option>
				<option value="deep">deep</option>
			</select>
		</label>
		<label class="temp">
			<span class="temp-label">temp</span>
			<input
				type="range"
				min="0"
				max="2"
				step="0.05"
				bind:value={temperature}
			/>
			<span class="temp-value">{temperature.toFixed(2)}</span>
		</label>
		{#if contextWindow && contextWindow > 0}
			<div
				class:warn={contextPercent !== null && contextPercent >= 80}
				class:hot={contextPercent !== null && contextPercent >= 95}
				class="context-meter"
				title={contextTitle}
				aria-label={contextTitle || "Context usage"}
			>
				<span class="context-percent">{contextPercent === null ? "--" : `${contextPercent}%`}</span>
				<span>context</span>
			</div>
		{/if}
	</div>

	<div class="messages" bind:this={messagesEl}>
		{#if messages.length === 0}
			<p class="empty">No messages yet.</p>
		{:else}
			{#each messages as msg, i (msg.clientKey ?? msg.id ?? `placeholder-${i}`)}
				<ChatMessage
					{msg}
					index={i}
					{streaming}
					isStreaming={i === streamingIdx}
					editing={editingIdx === i}
					editable={msg.role === "user" && !streaming && editingIdx === null}
					bind:editContent
					reaction={msg.id === undefined ? undefined : reactions[msg.id]}
					onStartEdit={() => startEdit(i)}
					onSaveEdit={() => void saveEdit()}
					onRevert={() => void revertHere(i)}
					onCancelEdit={cancelEdit}
					onReact={(type) => { if (msg.id !== undefined) void react(msg.id, type) }}
				/>
			{/each}
		{/if}
	</div>

	{#if commandPanel || commandSuggestions.length > 0}
		<div class="slash-panel">
			{#if commandPanel === "sessions"}
				<div class="slash-panel-head">
					<span>sessions</span>
					<button type="button" class="panel-close" onclick={() => (commandPanel = null)} aria-label="Close sessions">x</button>
				</div>
				<div class="slash-list">
					{#each sessions as session}
						<button
							type="button"
							class:selected={session.id === sessionId}
							class="slash-row"
							onclick={() => selectSession(session.id)}
						>
							<span class="slash-name">{session.name}</span>
							{#if session.latest_message}
								<span class="slash-detail">{session.latest_message}</span>
							{/if}
						</button>
					{/each}
				</div>
			{:else if commandPanel === "models"}
				<div class="slash-panel-head">
					<span>models</span>
					<button type="button" class="panel-close" onclick={() => (commandPanel = null)} aria-label="Close models">x</button>
				</div>
				<div class="slash-list">
					{#if modelOptions.length === 0}
						<div class="slash-empty">No models reported by the configured endpoint.</div>
					{:else}
						{#each modelOptions as model}
							<button
								type="button"
								class:selected={model === defaultModel}
								class="slash-row"
								onclick={() => selectModel(model)}
							>
								<span class="slash-name">{model}</span>
								{#if model === defaultModel}
									<span class="slash-detail">active</span>
								{/if}
							</button>
						{/each}
					{/if}
				</div>
			{:else}
				<div class="slash-panel-head">
					<span>{commandPanel === "help" ? "slash commands" : "commands"}</span>
					<button type="button" class="panel-close" onclick={() => (commandPanel = null)} aria-label="Close commands">x</button>
				</div>
				<div class="slash-list">
					{#each (commandSuggestions.length > 0 ? commandSuggestions : slashItems) as command}
						<button type="button" class="slash-row" onclick={() => fillSlashCommand(command)}>
							<span class="slash-name">{command.usage}</span>
							<span class="slash-detail">{command.description}</span>
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	{#if commandStatus || commandBusy}
		<div class:error={commandStatus?.kind === "error"} class="command-status">
			{commandBusy ? "Working..." : commandStatus?.text}
		</div>
	{/if}

	{#if pendingImages.length > 0 || uploadError}
		<div class="pending-row">
			{#each pendingImages as image, i}
				<div class="pending-image">
					<img src={image.url ?? `/api/assets/${image.assetId}`} alt={image.filename} />
					<button class="remove-image" type="button" onclick={() => removePendingImage(i)} aria-label="Remove image">x</button>
				</div>
			{/each}
			{#if uploadError}
				<span class="upload-error">{uploadError}</span>
			{/if}
		</div>
	{/if}

	<div class="input-row">
		<input
			bind:this={fileInputEl}
			class="file-input"
			type="file"
			accept="image/*"
			capture="environment"
			multiple
			onchange={(e) => uploadFiles(e.currentTarget.files)}
			disabled={streaming || uploading || commandBusy}
		/>
		<button
			class="attach"
			type="button"
			onclick={() => fileInputEl?.click()}
			disabled={streaming || uploading || commandBusy}
			title="Attach image"
			aria-label="Attach image"
		>
			+
		</button>
		<textarea
			bind:this={textareaEl}
			bind:value={input}
			{onkeydown}
			placeholder="Message… or /help"
			rows="3"
			disabled={streaming || commandBusy}
		></textarea>
		{#if streaming}
			<button class="stop" onclick={stop}>Stop</button>
		{:else}
			<button onclick={send} disabled={(!input.trim() && pendingImages.length === 0) || uploading || commandBusy}>Send</button>
		{/if}
	</div>
</div>

<style>
	.chat {
		display: flex;
		flex-direction: column;
		height: 100%;
		overflow: hidden;
	}

	.toolbar {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.3rem 0.75rem;
		border-bottom: 1px solid var(--border);
		background: var(--surface);
		flex-shrink: 0;
	}

	.temp {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.8rem;
		color: var(--muted);
		flex: 1;
	}

	.mode {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.8rem;
		color: var(--muted);
	}

	.mode select {
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: 6px;
		color: var(--text);
		font: inherit;
		padding: 0.25rem 0.45rem;
	}

	.mode-label,
	.temp-label {
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}

	.temp input[type="range"] {
		flex: 1;
		max-width: 220px;
		accent-color: var(--primary);
	}

	.temp-value {
		font-family: monospace;
		color: var(--text);
		min-width: 2.5em;
		text-align: right;
	}

	.context-meter {
		display: inline-flex;
		align-items: baseline;
		gap: 0.28rem;
		min-width: 6.5rem;
		justify-content: flex-end;
		color: var(--muted);
		font-size: 0.78rem;
		white-space: nowrap;
	}

	.context-percent {
		color: var(--text);
		font-family: monospace;
		font-size: 0.85rem;
	}

	.context-meter.warn .context-percent {
		color: #ffd166;
	}

	.context-meter.hot .context-percent {
		color: #ff7b7b;
	}

	.messages {
		flex: 1;
		overflow-y: auto;
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.empty {
		color: var(--muted);
		font-size: 1rem;
		text-align: center;
		margin-top: 2rem;
	}

	.input-row {
		display: flex;
		gap: 0.5rem;
		padding: 0.75rem;
		border-top: 1px solid var(--border);
		align-items: flex-end;
	}

	.pending-row {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
		padding: 0.6rem 0.75rem 0;
		border-top: 1px solid var(--border);
	}

	.slash-panel {
		margin: 0.6rem 0.75rem 0;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: color-mix(in srgb, var(--surface) 92%, #000 8%);
		box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
		overflow: hidden;
		flex-shrink: 0;
	}

	.slash-panel-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.45rem 0.6rem;
		border-bottom: 1px solid var(--border);
		color: var(--muted);
		font-size: 0.75rem;
		text-transform: uppercase;
	}

	.slash-list {
		display: flex;
		flex-direction: column;
		max-height: 16rem;
		overflow-y: auto;
	}

	.slash-row {
		display: grid;
		grid-template-columns: minmax(7rem, 0.35fr) minmax(0, 1fr);
		align-items: baseline;
		gap: 0.7rem;
		width: 100%;
		padding: 0.5rem 0.65rem;
		border: 0;
		border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
		border-radius: 0;
		background: transparent;
		color: var(--text);
		text-align: left;
		align-self: stretch;
	}

	.slash-row:hover,
	.slash-row.selected {
		background: color-mix(in srgb, var(--primary) 12%, transparent);
	}

	.slash-row:last-child {
		border-bottom: 0;
	}

	.slash-name {
		font-family: monospace;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.slash-detail {
		min-width: 0;
		color: var(--muted);
		font-size: 0.82rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.slash-empty {
		padding: 0.75rem;
		color: var(--muted);
		font-size: 0.85rem;
	}

	.panel-close {
		width: 1.6rem;
		height: 1.6rem;
		padding: 0;
		border: 1px solid var(--border);
		background: var(--bg);
		color: var(--muted);
		font-size: 0.8rem;
		line-height: 1;
		align-self: center;
	}

	.command-status {
		margin: 0.5rem 0.75rem 0;
		color: var(--muted);
		font-size: 0.84rem;
		flex-shrink: 0;
	}

	.command-status.error {
		color: #ff7b7b;
	}

	.pending-image {
		position: relative;
		width: 64px;
		height: 64px;
		border: 1px solid var(--border);
		border-radius: 6px;
		overflow: hidden;
		background: var(--surface);
	}

	.pending-image img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
	}

	.upload-error {
		color: #ff6b6b;
		font-size: 0.85rem;
	}

	.file-input {
		display: none;
	}

	textarea {
		flex: 1;
		background: var(--bg);
		border: 1px solid var(--border);
		color: var(--text);
		padding: 0.5rem 0.6rem;
		border-radius: 4px;
		font-family: inherit;
		font-size: 1rem;
		resize: none;
		line-height: 1.5;
	}

	textarea:focus {
		outline: 1px solid var(--primary);
		border-color: var(--primary);
	}

	textarea:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	button {
		background: var(--primary);
		color: #000;
		border: none;
		padding: 0.5rem 1rem;
		border-radius: 4px;
		cursor: pointer;
		font-family: inherit;
		font-size: 1rem;
		white-space: nowrap;
		align-self: flex-end;
	}

	button.attach {
		width: 2.5rem;
		padding: 0.5rem 0;
		background: var(--surface);
		color: var(--text);
		border: 1px solid var(--border);
		font-weight: bold;
	}

	button.remove-image {
		position: absolute;
		top: 0.2rem;
		right: 0.2rem;
		width: 1.25rem;
		height: 1.25rem;
		padding: 0;
		border-radius: 50%;
		background: rgba(0, 0, 0, 0.75);
		color: #fff;
		font-size: 0.75rem;
		line-height: 1;
	}

	button:disabled {
		opacity: 0.5;
		cursor: default;
	}

	button.stop {
		background: var(--border);
		color: var(--text);
	}

	button.stop:hover {
		background: var(--muted);
	}
</style>

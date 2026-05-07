<script lang="ts">
	import { tick } from "svelte"
	import ChatMessage from "$lib/components/chat/ChatMessage.svelte"
	import { clearChatSegmentCache, type LocalChatMessage, type ReactionType } from "$lib/chat-view"
	import { errorMessage, isAbortError } from "$lib/errors"
	import { sessionStore, type SessionRow } from "$lib/store/session"
	import { clientId } from "$lib/client-id"
	import { normalizeRunMode, type RunMode } from "$lib/run-mode"
	import {
		contentText,
		normalizeContent,
		textContent,
		type Asset,
		type ImagePart,
		type MessageContent,
	} from "$lib/types/chat"

	const COMPACT_SENTINEL = "\n__COMPACT__:"
	const ERROR_SENTINEL = "\n__ERROR__:"
	const SENTINEL_OVERLAP = Math.max(COMPACT_SENTINEL.length, ERROR_SENTINEL.length)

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
	let messagesEl: HTMLElement
	let textareaEl: HTMLTextAreaElement
	let fileInputEl: HTMLInputElement
	let abortController: AbortController | null = null
	let currentRunId: string | null = null

	const TEMPERATURE_KEY = "assistant.chatTemperature"
	const RUN_MODE_KEY = "assistant.chatRunMode"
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

	function stop() {
		if (sessionId) {
			const query = currentRunId ? `runId=${encodeURIComponent(currentRunId)}` : `sessionId=${encodeURIComponent(sessionId)}`
			void fetch(`/api/chat?${query}`, { method: "DELETE" })
		}
		abortController?.abort()
	}

	function notify(title: string, body: string) {
		if (typeof document === "undefined" || document.visibilityState === "visible") return
		if (typeof Notification === "undefined" || Notification.permission !== "granted") return
		new Notification(title, { body })
	}

	async function loadMessagesAndReactions(id: string): Promise<{
		messages: LocalChatMessage[]
		reactions: Record<number, ReactionType>
	}> {
		const [loaded, reactionMap] = await Promise.all([
			sessionStore.loadMessages(id),
			fetch(`/api/sessions/${id}/reactions`).then((r) => r.ok ? r.json() : {}),
		])
		return {
			messages: loaded.map((m) => ({ id: m.id, role: m.role as "user" | "assistant", content: normalizeContent(m.content) })),
			reactions: reactionMap as Record<number, ReactionType>,
		}
	}

	async function reloadSessionMessages(id: string, reconnect = true) {
		const loaded = await loadMessagesAndReactions(id)
		if (id !== activeId) return
		messages = loaded.messages
		reactions = loaded.reactions
		if (reconnect) void reconnectActiveRun(id)
	}

	// Load messages when sessionId changes
	$effect(() => {
		let cancelled = false
		async function load() {
			if (sessionId === null) return
			await reloadSessionMessages(sessionId, !cancelled)
		}
		load()
		return () => { cancelled = true }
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

		input = ""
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

		// Persist user message
		await sessionStore.appendMessage(sessionId, "user", userContent)

		await tick()
		scrollToBottom()

		abortController = new AbortController()
		try {
			const res = await fetch("/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					messages: messages.slice(0, -1),
					sessionId,
					temperature,
					mode: runMode,
					...(agentId ? { agentId } : {}),
				}),
				signal: abortController.signal,
			})
			currentRunId = res.headers.get("X-Chat-Run-Id")
			const assistantMessageId = Number(res.headers.get("X-Assistant-Message-Id") ?? "")
			const serverAssistantId = Number.isFinite(assistantMessageId) && assistantMessageId > 0 ? assistantMessageId : null

			// Bail out if user switched sessions
			if (sessionId !== activeId) return

			if (!res.ok) {
				setTextPartAt(assistantIdx, `Error: ${await res.text()}`)
				return
			}

			if (!res.body) {
				setTextPartAt(assistantIdx, "Error: empty response body")
				return
			}

			await consumeChatResponse(res, assistantIdx, serverAssistantId)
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

	async function reconnectActiveRun(id: string) {
		if (streaming) return
		abortController?.abort()
		abortController = new AbortController()
		try {
			const res = await fetch(`/api/chat?sessionId=${encodeURIComponent(id)}`, { signal: abortController.signal })
			if (id !== activeId) return
			if (res.status === 204) return
			if (!res.ok || !res.body) return
			currentRunId = res.headers.get("X-Chat-Run-Id")
			if (!currentRunId) return
			const assistantMessageId = Number(res.headers.get("X-Assistant-Message-Id") ?? "")
			const serverAssistantId = Number.isFinite(assistantMessageId) && assistantMessageId > 0 ? assistantMessageId : null
			let assistantIdx = serverAssistantId !== null ? messages.findIndex((m) => m.id === serverAssistantId) : -1
			if (assistantIdx === -1) {
				messages = [...messages, { role: "assistant", content: textContent(""), id: serverAssistantId ?? undefined }]
				assistantIdx = messages.length - 1
			} else {
				replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: textContent("") })
			}
			streaming = true
			streamingIdx = assistantIdx
			await consumeChatResponse(res, assistantIdx, serverAssistantId)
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

	async function consumeChatResponse(res: Response, assistantIdx: number, serverAssistantId: number | null) {
		if (!res.body || sessionId === null) return
		const reader = res.body.getReader()
		const decoder = new TextDecoder()

		let assistantContent = ""
		let sentinelKind: "compact" | "error" | null = null
		let sentinelIdx = -1
		let visibleEnd = 0
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			if (sessionId !== activeId) break
			const prevLen = assistantContent.length
			assistantContent += decoder.decode(value, { stream: true })
			// Only scan the new chunk (with a small overlap for split sentinels) to keep this O(N).
			if (sentinelIdx === -1) {
				const scanFrom = Math.max(0, prevLen - SENTINEL_OVERLAP)
				const compactAt = assistantContent.indexOf(COMPACT_SENTINEL, scanFrom)
				const errorAt = assistantContent.indexOf(ERROR_SENTINEL, scanFrom)
				if (compactAt !== -1 && (errorAt === -1 || compactAt < errorAt)) {
					sentinelKind = "compact"
					sentinelIdx = compactAt
				} else if (errorAt !== -1) {
					sentinelKind = "error"
					sentinelIdx = errorAt
				}
				visibleEnd = sentinelIdx === -1 ? assistantContent.length : sentinelIdx
			}
			setTextPartAt(assistantIdx, assistantContent.slice(0, visibleEnd))
			scrollToBottom()
		}

		if (sessionId !== activeId) return

		if (sentinelKind === "compact") {
			const payload = assistantContent.slice(sentinelIdx + COMPACT_SENTINEL.length).trim()
			try {
				type CompactedMessage = { role: "user" | "assistant"; content: MessageContent | string }
				const compacted: CompactedMessage[] = JSON.parse(atob(payload))
				await sessionStore.replaceMessages(sessionId, compacted)
				// Reload from DB to pick up fresh autoincrement IDs and refreshed reactions.
				const loaded = await loadMessagesAndReactions(sessionId)
				messages = loaded.messages
				reactions = loaded.reactions
				await tick()
				scrollToBottom()
			} catch (e) {
				console.error("Context compaction parse error:", e)
				const displayContent = await assistantContentFromText(assistantContent.slice(0, sentinelIdx))
				const current = messages[assistantIdx]
				if (current) replaceMessageAt(assistantIdx, { ...current, content: displayContent, id: serverAssistantId ?? current.id })
				if (serverAssistantId === null) await sessionStore.appendMessage(sessionId, "assistant", displayContent)
			}
		} else if (sentinelKind === "error") {
			const errorMsg = assistantContent.slice(sentinelIdx + ERROR_SENTINEL.length).trim()
			const before = assistantContent.slice(0, sentinelIdx)
			if (before.trim()) {
				// Persist whatever streamed before the error so the partial reply isn't lost.
				const displayContent = await assistantContentFromText(before)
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
			if (errorMsg) console.error("Chat stream error:", errorMsg)
			if (errorMsg) notify("Assistant failed", errorMsg)
		} else if (assistantContent) {
			const displayContent = await assistantContentFromText(assistantContent)
			if (serverAssistantId === null) {
				const assistantMsg = await sessionStore.appendMessage(sessionId, "assistant", displayContent)
				if (messages[assistantIdx]) replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: displayContent, id: assistantMsg?.id })
			} else if (messages[assistantIdx]) {
				replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: displayContent, id: serverAssistantId })
			}
			notify("Assistant finished", contentText(displayContent).slice(0, 120) || "Reply completed")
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
			for (const file of Array.from(files)) {
				const form = new FormData()
				form.set("file", file)
				form.set("source", "upload")
				const res = await fetch("/api/assets", { method: "POST", body: form })
				if (!res.ok) throw new Error(await res.text())
				const asset: Asset = await res.json()
				pendingImages = [...pendingImages, {
					type: "image",
					assetId: asset.id,
					mimeType: asset.mimeType,
					filename: asset.filename,
					url: asset.url,
					width: asset.width ?? null,
					height: asset.height ?? null,
					sizeBytes: asset.sizeBytes,
					source: "upload",
				}]
			}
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

	function setTextPart(content: MessageContent, text: string): MessageContent {
		const next: MessageContent = {
			version: content.version,
			parts: content.parts.map((part) => part.type === "text" ? { ...part } : part),
		}
		const existing = next.parts.find((part): part is { type: "text"; text: string } => part.type === "text")
		if (existing) existing.text = text
		else next.parts.unshift({ type: "text", text })
		return next
	}

	function setTextPartAt(index: number, text: string) {
		const current = messages[index]
		if (!current) return
		replaceMessageAt(index, { ...current, content: setTextPart(current.content, text) })
	}

	function replaceMessageAt(index: number, message: LocalChatMessage) {
		if (index < 0 || index >= messages.length) return
		messages = messages.map((existing, i) => i === index ? message : existing)
	}

	function scrollToBottom() {
		if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight
	}

	async function assistantContentFromText(text: string): Promise<MessageContent> {
		const regex = /!\[([^\]]*)\]\((\/api\/assets\/([^) \t\n]+))\)/g
		const matches = Array.from(text.matchAll(regex))
		const images = await Promise.all(
			matches.map((m) => imagePartFromAssetMarkdown(m[3], m[2], m[1])),
		)
		const parts: MessageContent["parts"] = []
		let cursor = 0
		for (let i = 0; i < matches.length; i++) {
			const match = matches[i]
			const index = match.index ?? 0
			const before = text.slice(cursor, index)
			if (before) parts.push({ type: "text", text: before })
			parts.push(images[i] ?? { type: "text", text: match[0] })
			cursor = index + match[0].length
		}
		const tail = text.slice(cursor)
		if (tail) parts.push({ type: "text", text: tail })
		return parts.length > 0 ? { version: 1, parts } : textContent(text)
	}

	async function imagePartFromAssetMarkdown(assetId: string, url: string, alt: string): Promise<ImagePart | null> {
		try {
			const res = await fetch(`${url}?meta=1`)
			if (!res.ok) return null
			const asset: Asset = await res.json()
			return {
				type: "image",
				assetId: asset.id || assetId,
				mimeType: asset.mimeType,
				filename: asset.filename,
				url: asset.url,
				alt: alt || asset.filename,
				width: asset.width ?? null,
				height: asset.height ?? null,
				sizeBytes: asset.sizeBytes,
				source: "tool",
			}
		} catch {
			return null
		}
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
		if (current === type) {
			const res = await fetch(`/api/messages/${messageId}/reaction`, { method: 'DELETE' })
			if (!res.ok) return
			const next = { ...reactions }
			delete next[messageId]
			reactions = next
		} else {
			const res = await fetch(`/api/messages/${messageId}/reaction`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ type }),
			})
			if (!res.ok) return
			reactions = { ...reactions, [messageId]: type }
		}
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault()
			send()
		}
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
			disabled={streaming || uploading}
		/>
		<button
			class="attach"
			type="button"
			onclick={() => fileInputEl?.click()}
			disabled={streaming || uploading}
			title="Attach image"
			aria-label="Attach image"
		>
			+
		</button>
		<textarea
			bind:this={textareaEl}
			bind:value={input}
			{onkeydown}
			placeholder="Message… (Enter to send, Shift+Enter for newline)"
			rows="3"
			disabled={streaming}
		></textarea>
		{#if streaming}
			<button class="stop" onclick={stop}>Stop</button>
		{:else}
			<button onclick={send} disabled={(!input.trim() && pendingImages.length === 0) || uploading}>Send</button>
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

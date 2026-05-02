<script lang="ts">
	import { tick } from "svelte"
	import { marked } from "marked"
	import { sessionStore, type SessionRow } from "$lib/store/session"
	import { clientId } from "$lib/client-id"
	import { normalizeRunMode, type RunMode } from "$lib/run-mode"
	import { parseSegments, type Segment } from "$lib/think-segments"
	import {
		contentText,
		normalizeContent,
		textContent,
		type Asset,
		type ChatMessage,
		type ImagePart,
		type MessageContent,
	} from "$lib/types/chat"

	marked.setOptions({ breaks: true })

	const COMPACT_SENTINEL = "\n__COMPACT__:"
	const ERROR_SENTINEL = "\n__ERROR__:"
	const SENTINEL_OVERLAP = Math.max(COMPACT_SENTINEL.length, ERROR_SENTINEL.length)
	const REACTION_TYPES: ReadonlyArray<readonly [ReactionType, string]> = [
		['heart', '❤️'],
		['thumbs_up', '👍'],
		['thumbs_down', '👎'],
	]
	const SEGMENT_CACHE_LIMIT = 200

	// Explicit sync wrapper — marked.parse() is string when no async extensions are registered
	function renderMarkdown(text: string): string {
		return marked.parse(text) as string
	}

	// Cache parsed segments by content — only completed (non-streaming) messages
	// are memoized, otherwise the cache grows O(N²) in characters as the streaming
	// message produces a new key on every chunk. Capped at SEGMENT_CACHE_LIMIT
	// entries with FIFO eviction so a long session doesn't accumulate megabytes
	// of orphan strings.
	const segmentCache = new Map<string, Segment[]>()
	function getCachedSegments(content: string, isStreaming: boolean): Segment[] {
		if (isStreaming) return parseSegments(content)
		let segs = segmentCache.get(content)
		if (!segs) {
			segs = parseSegments(content)
			if (segmentCache.size >= SEGMENT_CACHE_LIMIT) {
				const firstKey = segmentCache.keys().next().value
				if (firstKey !== undefined) segmentCache.delete(firstKey)
			}
			segmentCache.set(content, segs)
		}
		return segs
	}

	// Clear cache when switching sessions to avoid stale entries
	$effect(() => {
		segmentCache.clear()
		void sessionId  // explicit dependency
	})

	const storeSnapshot = $derived($sessionStore as { sessions: SessionRow[]; activeId: string | null })
	const activeId = $derived(storeSnapshot.activeId)
	const sessions = $derived(storeSnapshot.sessions)
	const sessionId = $derived(activeId)
	const agentId = $derived(sessions.find((s) => s.id === activeId)?.agent_id ?? null)

	type ReactionType = 'heart' | 'thumbs_up' | 'thumbs_down'
	type LocalChatMessage = ChatMessage & { clientKey?: string }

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

	async function reloadSessionMessages(id: string, reconnect = true) {
		const [loaded, reactionMap] = await Promise.all([
			sessionStore.loadMessages(id),
			fetch(`/api/sessions/${id}/reactions`).then((r) => r.ok ? r.json() : {}),
		])
		if (id !== activeId) return
		messages = loaded.map((m) => ({ id: m.id, role: m.role as "user" | "assistant", content: normalizeContent(m.content) }))
		reactions = reactionMap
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
		} catch (err: any) {
			if (err.name !== "AbortError" && sessionId === activeId) {
				setTextPartAt(assistantIdx, `Error: ${err.message}`)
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
		} catch (err: any) {
			if (err.name !== "AbortError") console.error("Chat reconnect failed:", err)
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
				const [loaded, reactionMap] = await Promise.all([
					sessionStore.loadMessages(sessionId),
					fetch(`/api/sessions/${sessionId}/reactions`).then((r) => r.ok ? r.json() : {}),
				])
				messages = loaded.map((m) => ({ id: m.id, role: m.role as "user" | "assistant", content: normalizeContent(m.content) }))
				reactions = reactionMap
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
				} else {
					if (messages[assistantIdx]) replaceMessageAt(assistantIdx, { ...messages[assistantIdx], content: displayContent, id: serverAssistantId })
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
		} catch (err: any) {
			uploadError = err.message || "Upload failed"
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
		const [loaded, reactionMap] = await Promise.all([
			sessionStore.loadMessages(sessionId),
			fetch(`/api/sessions/${sessionId}/reactions`).then((r) => r.ok ? r.json() : {}),
		])
		messages = loaded.map((m) => ({ id: m.id, role: m.role as "user" | "assistant", content: normalizeContent(m.content) }))
		reactions = reactionMap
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
				<div class="message {msg.role}" class:editable={msg.role === "user" && !streaming && editingIdx === null}>
					{#if msg.role === "user" && editingIdx === i}
						<div class="edit-area">
							<textarea
								class="edit-textarea"
								bind:value={editContent}
								onkeydown={(e) => {
									if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); saveEdit() }
									if (e.key === "Escape") cancelEdit()
								}}
							></textarea>
							{#each msg.content.parts as part}
								{#if part.type === "image"}
									<figure class="image-part">
										<img src={part.url ?? `/api/assets/${part.assetId}`} alt={part.alt ?? part.filename} />
										<figcaption>{part.filename}</figcaption>
									</figure>
								{/if}
							{/each}
							<div class="edit-actions">
								<button class="edit-btn primary" onclick={saveEdit}>Resend</button>
								<button class="edit-btn" onclick={() => revertHere(i)}>Revert</button>
								<button class="edit-btn" onclick={cancelEdit}>Cancel</button>
							</div>
						</div>
					{:else}
						<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<div
							class="content"
							onclick={msg.role === "user" && !streaming && editingIdx === null ? () => startEdit(i) : undefined}
							role={msg.role === "user" ? "button" : undefined}
							tabindex={msg.role === "user" ? 0 : undefined}
							onkeydown={msg.role === "user" ? (e) => { if (e.key === "Enter") startEdit(i) } : undefined}
						>
							{#each msg.content.parts as part}
								{#if part.type === "text"}
									{#each getCachedSegments(part.text, i === streamingIdx) as seg}
										{#if seg.type === "think"}
											<details open={streaming && i === streamingIdx}>
												<summary>Thinking</summary>
												<div class="think">{@html renderMarkdown(seg.text)}</div>
											</details>
										{:else if seg.type === "tool"}
											<div class="tool">calling tools: {seg.text}</div>
										{:else}
											<div class={seg.type}>{@html renderMarkdown(seg.text)}</div>
										{/if}
									{/each}
								{:else}
									<figure class="image-part">
										<img src={part.url ?? `/api/assets/${part.assetId}`} alt={part.alt ?? part.filename} />
										<figcaption>{part.filename}</figcaption>
									</figure>
								{/if}
							{/each}
						</div>
						{#if msg.role === "assistant" && msg.id !== undefined && i !== streamingIdx}
							<div class="reactions">
								{#each REACTION_TYPES as [type, emoji]}
									<button
										class="reaction-btn"
										class:active={reactions[msg.id] === type}
										onclick={() => react(msg.id!, type)}
										title={type.replace('_', ' ')}
									>{emoji}</button>
								{/each}
							</div>
						{/if}
					{/if}
				</div>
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

	.message {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.message.user {
		border-left: 3px solid #ffb000;
		padding-left: 0.5rem;
	}

	.message.editable .content {
		cursor: pointer;
		transition: background 0.1s;
		border-radius: 3px;
		margin-left: -0.25rem;
		padding: 0 0.25rem;
	}

	.message.editable .content:hover {
		background: var(--surface);
	}

	.edit-area {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.edit-textarea {
		width: 100%;
		min-height: 3rem;
		background: var(--bg);
		border: 1px solid var(--primary);
		color: var(--text);
		padding: 0.5rem 0.6rem;
		border-radius: 4px;
		font-family: inherit;
		font-size: 1rem;
		line-height: 1.5;
		resize: vertical;
	}

	.edit-textarea:focus {
		outline: 1px solid var(--primary);
	}

	.edit-actions {
		display: flex;
		gap: 0.5rem;
	}

	.edit-btn {
		padding: 0.3rem 0.75rem;
		font-size: 0.85rem;
		background: var(--surface);
		color: var(--text);
		border: 1px solid var(--border);
		border-radius: 3px;
		cursor: pointer;
		align-self: auto;
	}

	.edit-btn:hover {
		border-color: var(--muted);
	}

	.edit-btn.primary {
		background: var(--primary);
		color: #000;
		border-color: var(--primary);
	}
	details {
		margin: 0.5rem 0;
	}
	details summary {
		cursor: pointer;
		font-weight: bold;
		color: var(--muted);
	}

	.content {
		font-size: 1rem;
		line-height: 1.6;
		word-break: break-word;
	}

	.content .think { color: var(--muted); margin-bottom: 0.5rem; font-size: 0.85rem; }
	.content .tool  { color: var(--muted); margin: 0.25rem 0; font-size: 0.85rem; font-style: italic; }
	.content .text  { color: var(--text); }

	.image-part {
		margin: 0.4rem 0;
		max-width: min(420px, 100%);
	}

	.image-part img {
		display: block;
		max-width: 100%;
		max-height: 420px;
		border-radius: 6px;
		border: 1px solid var(--border);
		object-fit: contain;
		background: var(--surface);
	}

	.image-part figcaption {
		margin-top: 0.25rem;
		color: var(--muted);
		font-size: 0.8rem;
	}

	.content :global(p)            { margin: 0 0 0.6em; }
	.content :global(p:last-child) { margin-bottom: 0; }
	.content :global(h1)           { font-size: 1.4rem; margin: 0.8em 0 0.4em; }
	.content :global(h2)           { font-size: 1.2rem; margin: 0.8em 0 0.4em; }
	.content :global(h3)           { font-size: 1.05rem; margin: 0.8em 0 0.4em; }
	.content :global(ul),
	.content :global(ol)           { margin: 0.4em 0; padding-left: 1.5em; }
	.content :global(li)           { margin: 0.2em 0; }
	.content :global(code)         { background: var(--surface); border: 1px solid var(--border); border-radius: 3px; padding: 0.1em 0.35em; font-size: 0.9em; font-family: monospace; }
	.content :global(pre)          { background: var(--surface); border: 1px solid var(--border); border-radius: 4px; padding: 0.75em 1em; overflow-x: auto; margin: 0.5em 0; }
	.content :global(pre code)     { background: none; border: none; padding: 0; font-size: 1em; }
	.content :global(blockquote)   { border-left: 3px solid var(--border); margin: 0.5em 0; padding: 0.2em 0.75em; color: var(--muted); }
	.content :global(hr)           { border: none; border-top: 1px solid var(--border); margin: 0.75em 0; }
	.content :global(a)            { color: var(--primary); text-decoration: none; }
	.content :global(a:hover)      { text-decoration: underline; }
	.content :global(strong)       { font-weight: bold; }
	.content :global(em)           { font-style: italic; }

	.reactions {
		display: flex;
		gap: 0.25rem;
		margin-top: 0.35rem;
		opacity: 0;
		transition: opacity 0.15s;
	}

	.message:hover .reactions {
		opacity: 1;
	}

	.reaction-btn {
		background: none;
		border: 1px solid transparent;
		border-radius: 4px;
		padding: 0.1rem 0.3rem;
		font-size: 0.9rem;
		cursor: pointer;
		color: inherit;
		line-height: 1;
		align-self: auto;
		white-space: nowrap;
		filter: grayscale(1);
		opacity: 0.5;
		transition: filter 0.1s, opacity 0.1s, border-color 0.1s;
	}

	.reaction-btn:hover {
		filter: grayscale(0);
		opacity: 1;
		border-color: var(--border);
	}

	.reaction-btn.active {
		filter: grayscale(0);
		opacity: 1;
		border-color: var(--border);
		background: var(--surface);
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

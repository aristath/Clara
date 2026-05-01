<script lang="ts">
	import { tick } from "svelte"
	import { marked } from "marked"
	import { sessionStore, type SessionRow } from "$lib/store/session"
	import { parseSegments, type Segment } from "$lib/think-segments"

	marked.setOptions({ breaks: true })

	// Explicit sync wrapper — marked.parse() is string when no async extensions are registered
	function renderMarkdown(text: string): string {
		return marked.parse(text) as string
	}

	// Cache parsed segments by content — only completed (non-streaming) messages
	// are memoized, otherwise the cache grows O(N²) in characters as the streaming
	// message produces a new key on every chunk.
	const segmentCache = new Map<string, Segment[]>()
	function getCachedSegments(content: string, isStreaming: boolean): Segment[] {
		if (isStreaming) return parseSegments(content)
		let segs = segmentCache.get(content)
		if (!segs) {
			segs = parseSegments(content)
			segmentCache.set(content, segs)
		}
		return segs
	}

	// Clear cache when switching sessions to avoid stale entries
	$effect(() => {
		segmentCache.clear()
		void sessionId  // explicit dependency
	})

	let { activeId, sessions } = $derived($sessionStore as { sessions: SessionRow[]; activeId: string | null })

	let sessionId = $state<string | null>(null)
	let agentId = $state<string | null>(null)

	$effect(() => {
		sessionId = activeId
		agentId = sessions.find((s) => s.id === activeId)?.agent_id ?? null
	})

	interface Message {
		role: "user" | "assistant"
		content: string
	}

	let messages: Message[] = $state([])
	let input = $state("")
	let streaming = $state(false)
	let streamingIdx = $state(-1)
	let messagesEl: HTMLElement
	let textareaEl: HTMLTextAreaElement
	let abortController: AbortController | null = null

	const TEMPERATURE_KEY = "assistant.chatTemperature"
	const DEFAULT_TEMPERATURE = 0.7
	let temperature = $state(
		typeof localStorage !== "undefined" && localStorage.getItem(TEMPERATURE_KEY) !== null
			? Number(localStorage.getItem(TEMPERATURE_KEY))
			: DEFAULT_TEMPERATURE,
	)
	$effect(() => {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(TEMPERATURE_KEY, String(temperature))
		}
	})

	function stop() {
		abortController?.abort()
	}

	// Load messages when sessionId changes
	$effect(() => {
		let cancelled = false
		async function load() {
			if (sessionId === null) return
			const loaded = await sessionStore.loadMessages(sessionId)
			if (!cancelled) {
				messages = loaded.map((m) => ({ role: m.role as "user" | "assistant", content: m.content }))
			}
		}
		load()
		return () => { cancelled = true }
	})

	async function send() {
		const text = input.trim()
		if (!text || !sessionId || sessionId !== activeId) return

		input = ""
		messages.push({ role: "user", content: text })
		messages.push({ role: "assistant", content: "" })
		const assistantIdx = messages.length - 1
		streaming = true
		streamingIdx = assistantIdx

		// Persist user message
		await sessionStore.appendMessage(sessionId, "user", text)

		await tick()
		scrollToBottom()

		abortController = new AbortController()
		try {
			const res = await fetch("/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					messages: messages.slice(0, -1),
					temperature,
					...(agentId ? { agentId } : {}),
				}),
				signal: abortController.signal,
			})

			// Bail out if user switched sessions
			if (sessionId !== activeId) return

			if (!res.ok) {
				messages[assistantIdx].content = `Error: ${await res.text()}`
				return
			}

			if (!res.body) {
				messages[assistantIdx].content = "Error: empty response body"
				return
			}

			const reader = res.body.getReader()
			const decoder = new TextDecoder()

			const COMPACT_SENTINEL = "\n__COMPACT__:"

			let assistantContent = ""
			while (true) {
				const { done, value } = await reader.read()
				if (done) break
				if (sessionId !== activeId) break
				assistantContent += decoder.decode(value, { stream: true })
				// Only show content before any compaction sentinel
				const sentinelIdx = assistantContent.indexOf(COMPACT_SENTINEL)
				messages[assistantIdx].content = sentinelIdx === -1 ? assistantContent : assistantContent.slice(0, sentinelIdx)
				scrollToBottom()
			}

			if (sessionId !== activeId) return

			// Check for context compaction signal at end of stream
			const sentinelIdx = assistantContent.indexOf(COMPACT_SENTINEL)
			if (sentinelIdx !== -1) {
				const payload = assistantContent.slice(sentinelIdx + COMPACT_SENTINEL.length).trim()
				try {
					type CompactedMessage = { role: "user" | "assistant"; content: string }
					const compacted: CompactedMessage[] = JSON.parse(atob(payload))
					// Replace DB history with compacted summary (covers full conversation including this exchange)
					await sessionStore.replaceMessages(sessionId, compacted)
					// Replace UI state — the compacted summary is the new conversation history
					messages = compacted
					await tick()
					scrollToBottom()
				} catch (e) {
					console.error("Context compaction parse error:", e)
					// Fall back to normal persist
					const displayContent = assistantContent.slice(0, sentinelIdx)
					messages[assistantIdx].content = displayContent
					await sessionStore.appendMessage(sessionId, "assistant", displayContent)
				}
			} else {
				// Persist completed assistant message
				if (assistantContent) {
					await sessionStore.appendMessage(sessionId, "assistant", assistantContent)
				}
			}
		} catch (err: any) {
			if (err.name !== "AbortError" && sessionId === activeId) {
				messages[assistantIdx].content = `Error: ${err.message}`
			}
		} finally {
			abortController = null
			streaming = false
			streamingIdx = -1
			await tick()
			if (sessionId === activeId) {
				textareaEl?.focus()
			}
		}
	}

	function scrollToBottom() {
		if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight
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
			{#each messages as msg, i}
				<div class="message {msg.role}">
		
					<div class="content">
						{#each getCachedSegments(msg.content, i === streamingIdx) as seg}
                            {#if seg.type === "think"}
                                <details open={streaming && i === streamingIdx}>
                                    <summary>Thinking</summary>
                                    <div class="think">{@html renderMarkdown(seg.text)}</div>
                                </details>
                            {:else}
                                <div class={seg.type}>{@html renderMarkdown(seg.text)}</div>
                            {/if}
						{/each}
					</div>
				</div>
			{/each}
		{/if}
	</div>

	<div class="input-row">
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
			<button onclick={send} disabled={!input.trim()}>Send</button>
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
	.content .text  { color: var(--text); }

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

	.input-row {
		display: flex;
		gap: 0.5rem;
		padding: 0.75rem;
		border-top: 1px solid var(--border);
		align-items: flex-end;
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

<script lang="ts">
	import { tick } from "svelte"

	interface Message {
		role: "user" | "assistant"
		content: string
	}

	type Segment = { type: "text" | "think"; text: string }

	function parseSegments(raw: string): Segment[] {
		const out: Segment[] = []
		let rest = raw
		while (rest.length > 0) {
			const start = rest.indexOf("<think>")
			if (start === -1) {
				out.push({ type: "text", text: rest })
				break
			}
			if (start > 0) out.push({ type: "text", text: rest.slice(0, start) })
			rest = rest.slice(start + 7)          // past "<think>"
			const end = rest.indexOf("</think>")
			if (end === -1) {
				out.push({ type: "think", text: rest }) // block still open (streaming)
				break
			}
			out.push({ type: "think", text: rest.slice(0, end) })
			rest = rest.slice(end + 8)            // past "</think>"
		}
		return out
	}

	let messages: Message[] = $state([])
	let input = $state("")
	let streaming = $state(false)
	let messagesEl: HTMLElement

	async function send() {
		const text = input.trim()
		if (!text || streaming) return

		input = ""
		messages.push({ role: "user", content: text })
		messages.push({ role: "assistant", content: "" })
		const assistantIdx = messages.length - 1
		streaming = true

		await tick()
		scrollToBottom()

		try {
			const res = await fetch("/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ messages: messages.slice(0, -1).slice(-40) }),
			})

			if (!res.ok) {
				messages[assistantIdx].content = `Error: ${await res.text()}`
				return
			}

			if (!res.body) { messages[assistantIdx].content = "Error: empty response body"; return }
			const reader = res.body.getReader()
			const decoder = new TextDecoder()

			while (true) {
				const { done, value } = await reader.read()
				if (done) break
				messages[assistantIdx].content += decoder.decode(value, { stream: true })
				scrollToBottom()
			}
		} catch (err: any) {
			messages[assistantIdx].content = `Error: ${err.message}`
		} finally {
			streaming = false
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
	<div class="messages" bind:this={messagesEl}>
		{#if messages.length === 0}
			<p class="empty">No messages yet.</p>
		{:else}
			{#each messages as msg}
				<div class="message {msg.role}">
					<span class="role">{msg.role}</span>
					<div class="content">
						{#each parseSegments(msg.content) as seg}
							<span class={seg.type}>{seg.text}</span>
						{/each}
					</div>
				</div>
			{/each}
		{/if}
	</div>

	<div class="input-row">
		<textarea
			bind:value={input}
			{onkeydown}
			placeholder="Message… (Enter to send, Shift+Enter for newline)"
			rows="3"
			disabled={streaming}
		></textarea>
		<button onclick={send} disabled={streaming || !input.trim()}>
			{streaming ? "…" : "Send"}
		</button>
	</div>
</div>

<style>
	.chat {
		display: flex;
		flex-direction: column;
		height: 100%;
		overflow: hidden;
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
		font-size: 0.85rem;
		text-align: center;
		margin-top: 2rem;
	}

	.message {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.role {
		font-size: 0.7rem;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--muted);
	}

	.message.user .role { color: var(--primary); }

	.content {
		font-size: 0.9rem;
		line-height: 1.6;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.content .think { color: var(--muted); }
	.content .text  { color: var(--text); }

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
		font-size: 0.875rem;
		resize: none;
		line-height: 1.5;
	}

	textarea:focus {
		outline: 1px solid var(--primary);
		border-color: var(--primary);
	}

	button {
		background: var(--primary);
		color: #000;
		border: none;
		padding: 0.5rem 1rem;
		border-radius: 4px;
		cursor: pointer;
		font-family: inherit;
		font-size: 0.875rem;
		white-space: nowrap;
		align-self: flex-end;
	}

	button:disabled {
		opacity: 0.5;
		cursor: default;
	}
</style>

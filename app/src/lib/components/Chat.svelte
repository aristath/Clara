<script lang="ts">
	import { tick } from "svelte"
	import { marked } from "marked"
	import type { AgentConfig } from "$lib/server/agents"

	marked.setOptions({ breaks: true })

	// Explicit sync wrapper — marked.parse() is string when no async extensions are registered
	function renderMarkdown(text: string): string {
		return marked.parse(text) as string
	}

	// Cache parsed segments by content — avoids re-parsing completed messages on every streaming chunk
	const segmentCache = new Map<string, Segment[]>()
	function getCachedSegments(content: string): Segment[] {
		let segs = segmentCache.get(content)
		if (!segs) {
			segs = parseSegments(content)
			segmentCache.set(content, segs)
		}
		return segs
	}

	let {
		agents = [],
	}: {
		agents: AgentConfig[]
	} = $props()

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
			rest = rest.slice(start + 7)
			const end = rest.indexOf("</think>")
			if (end === -1) {
				out.push({ type: "think", text: rest })
				break
			}
			out.push({ type: "think", text: rest.slice(0, end) })
			rest = rest.slice(end + 8)
		}
		return out
	}

	let messages: Message[] = $state([])
	let input = $state("")
	let streaming = $state(false)
	let selectedAgentId = $state("")
	let messagesEl: HTMLElement
	let textareaEl: HTMLTextAreaElement

	let selectedAgent = $derived(agents.find((a) => a.id === selectedAgentId) ?? null)

	async function send() {
		const text = input.trim()
		if (!text) return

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
				body: JSON.stringify({
					messages: messages.slice(0, -1).slice(-40),
					...(selectedAgentId ? { agentId: selectedAgentId } : {}),
				}),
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
			await tick()
			textareaEl?.focus()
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
	<div class="agent-bar">
		<span class="agent-label">Agent</span>
		<select bind:value={selectedAgentId}>
			<option value="">Default</option>
			{#each agents as agent}
				<option value={agent.id}>{agent.name}</option>
			{/each}
		</select>
		{#if selectedAgent?.description}
			<span class="agent-desc">{selectedAgent.description}</span>
		{/if}
	</div>

	<div class="messages" bind:this={messagesEl}>
		{#if messages.length === 0}
			<p class="empty">No messages yet.</p>
		{:else}
			{#each messages as msg}
				<div class="message {msg.role}">
					<span class="role">{msg.role}</span>
					<div class="content">
						{#each getCachedSegments(msg.content) as seg}
							<div class={seg.type}>{@html renderMarkdown(seg.text)}</div>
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
		></textarea>
		<button onclick={send} disabled={!input.trim()}>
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

	.agent-bar {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		padding: 0.4rem 0.75rem;
		border-bottom: 1px solid var(--border);
		background: var(--surface);
		flex-shrink: 0;
	}

	.agent-label {
		font-size: 1.1rem;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--muted);
		white-space: nowrap;
	}

	.agent-bar select {
		background: var(--bg);
		border: 1px solid var(--border);
		color: var(--text);
		padding: 0.25rem 0.4rem;
		border-radius: 4px;
		font-family: inherit;
		font-size: 1.15rem;
	}

	.agent-desc {
		font-size: 1.1rem;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		flex: 1;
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
		font-size: 1.3rem;
		text-align: center;
		margin-top: 2rem;
	}

	.message {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.role {
		font-size: 1.1rem;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--muted);
	}

	.message.user .role { color: var(--primary); }

	.content {
		font-size: 1.4rem;
		line-height: 1.6;
		word-break: break-word;
	}

	.content .think { color: var(--muted); margin-bottom: 0.5rem; font-size: 0.85rem; }
	.content .text  { color: var(--text); }

	.content :global(p)            { margin: 0 0 0.6em; }
	.content :global(p:last-child) { margin-bottom: 0; }
	.content :global(h1)           { font-size: 1.6rem; margin: 0.8em 0 0.4em; }
	.content :global(h2)           { font-size: 1.4rem; margin: 0.8em 0 0.4em; }
	.content :global(h3)           { font-size: 1.25rem; margin: 0.8em 0 0.4em; }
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
		font-size: 1.35rem;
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
		font-size: 1.35rem;
		white-space: nowrap;
		align-self: flex-end;
	}

	button:disabled {
		opacity: 0.5;
		cursor: default;
	}
</style>

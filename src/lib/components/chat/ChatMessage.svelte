<script lang="ts">
	import {
		getCachedSegments,
		REACTION_TYPES,
		renderMarkdown,
		type LocalChatMessage,
		type ReactionType,
	} from "$lib/chat-view"

	let {
		msg,
		index,
		streaming,
		isStreaming,
		editing,
		editable,
		editContent = $bindable(""),
		reaction,
		onStartEdit,
		onSaveEdit,
		onRevert,
		onCancelEdit,
		onReact,
	} = $props<{
		msg: LocalChatMessage
		index: number
		streaming: boolean
		isStreaming: boolean
		editing: boolean
		editable: boolean
		editContent: string
		reaction?: ReactionType
		onStartEdit: () => void
		onSaveEdit: () => void | Promise<void>
		onRevert: () => void | Promise<void>
		onCancelEdit: () => void
		onReact: (type: ReactionType) => void | Promise<void>
	}>()
</script>

<div class="message {msg.role}" class:editable={editable}>
	{#if msg.role === "user" && editing}
		<div class="edit-area">
			<textarea
				class="edit-textarea"
				bind:value={editContent}
				onkeydown={(event) => {
					if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void onSaveEdit() }
					if (event.key === "Escape") onCancelEdit()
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
				<button class="edit-btn primary" onclick={() => void onSaveEdit()}>Resend</button>
				<button class="edit-btn" onclick={() => void onRevert()}>Revert</button>
				<button class="edit-btn" onclick={onCancelEdit}>Cancel</button>
			</div>
		</div>
	{:else}
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<div
			class="content"
			onclick={editable ? onStartEdit : undefined}
			role={editable ? "button" : undefined}
			tabindex={editable ? 0 : undefined}
			onkeydown={editable ? (event) => { if (event.key === "Enter") onStartEdit() } : undefined}
		>
			{#each msg.content.parts as part}
				{#if part.type === "text"}
					{#each getCachedSegments(part.text, isStreaming) as segment}
						{#if segment.type === "think"}
							<details open={streaming && isStreaming}>
								<summary>Thinking</summary>
								<div class="think">{@html renderMarkdown(segment.text)}</div>
							</details>
						{:else if segment.type === "tool"}
							<div class="tool">{@html renderMarkdown(segment.text)}</div>
						{:else}
							<div class={segment.type}>{@html renderMarkdown(segment.text)}</div>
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
		{#if msg.role === "assistant" && msg.id !== undefined && !isStreaming}
			<div class="reactions">
				{#each REACTION_TYPES as [type, emoji]}
					<button
						class="reaction-btn"
						class:active={reaction === type}
						onclick={() => void onReact(type)}
						title={type.replace("_", " ")}
					>{emoji}</button>
				{/each}
			</div>
		{/if}
	{/if}
</div>

<style>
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
		margin-left: -0.25rem;
		padding: 0 0.25rem;
		border-radius: 3px;
		cursor: pointer;
		transition: background 0.1s;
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
		padding: 0.5rem 0.6rem;
		border: 1px solid var(--primary);
		border-radius: 4px;
		background: var(--bg);
		color: var(--text);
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
		align-self: auto;
		padding: 0.3rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: 3px;
		background: var(--surface);
		color: var(--text);
		cursor: pointer;
		font-size: 0.85rem;
	}
	.edit-btn:hover {
		border-color: var(--muted);
	}
	.edit-btn.primary {
		border-color: var(--primary);
		background: var(--primary);
		color: #000;
	}
	details {
		margin: 0.5rem 0;
	}
	details summary {
		color: var(--muted);
		cursor: pointer;
		font-weight: bold;
	}
	.content {
		font-size: 1rem;
		line-height: 1.6;
		word-break: break-word;
	}
	.content .think { color: var(--muted); margin-bottom: 0.5rem; font-size: 0.85rem; }
	.content .tool  {
		color: var(--muted);
		margin: 0.35rem 0;
		padding: 0.45rem 0.6rem;
		border-left: 2px solid var(--border);
		background: var(--surface);
		font-size: 0.85rem;
	}
	.content .text  { color: var(--text); }
	.image-part {
		max-width: min(420px, 100%);
		margin: 0.4rem 0;
	}
	.image-part img {
		display: block;
		max-width: 100%;
		max-height: 420px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--surface);
		object-fit: contain;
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
		align-self: auto;
		padding: 0.1rem 0.3rem;
		border: 1px solid transparent;
		border-radius: 4px;
		background: none;
		color: inherit;
		cursor: pointer;
		filter: grayscale(1);
		font-size: 0.9rem;
		line-height: 1;
		opacity: 0.5;
		transition: filter 0.1s, opacity 0.1s, border-color 0.1s;
		white-space: nowrap;
	}
	.reaction-btn:hover {
		border-color: var(--border);
		filter: grayscale(0);
		opacity: 1;
	}
	.reaction-btn.active {
		border-color: var(--border);
		background: var(--surface);
		filter: grayscale(0);
		opacity: 1;
	}
</style>

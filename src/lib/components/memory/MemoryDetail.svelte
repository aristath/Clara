<script lang="ts">
	import {
		formatMemoryTime as formatTime,
		jsonPreview,
		type MemoryRecord,
	} from "$lib/memory-view"

	let {
		selected,
		actionBusy,
		actionError,
		onReinforce,
		onDelete,
		onSave,
	} = $props<{
		selected: MemoryRecord | null
		actionBusy: string
		actionError: string
		onReinforce: () => void | Promise<void>
		onDelete: () => void | Promise<void>
		onSave: (input: { content: string; tags: string[] | undefined; metadata: Record<string, unknown> | undefined }) => void | Promise<void>
	}>()

	let contentDraft = $state("")
	let tagsDraft = $state("[]")
	let metadataDraft = $state("{}")
	let editError = $state("")

	$effect(() => {
		if (!selected) {
			contentDraft = ""
			tagsDraft = "[]"
			metadataDraft = "{}"
			editError = ""
			return
		}
		contentDraft = selected.content
		tagsDraft = formatJsonDraft(selected.tags, [])
		metadataDraft = formatJsonDraft(selected.metadata, {})
		editError = ""
	})

	function formatJsonDraft(value: unknown, fallback: unknown): string {
		if (value === null || value === undefined || value === "") return JSON.stringify(fallback, null, 2)
		return JSON.stringify(value, null, 2)
	}

	function parseTags(): string[] | undefined {
		const value = parseJsonDraft(tagsDraft, "tags")
		if (value === undefined) return undefined
		if (!Array.isArray(value)) throw new Error("tags must be a JSON array")
		const tags = value.map((item, index) => {
			if (typeof item !== "string") throw new Error(`tags[${index}] must be a string`)
			return item.trim()
		}).filter(Boolean)
		return tags.length ? [...new Set(tags)] : undefined
	}

	function parseMetadata(): Record<string, unknown> | undefined {
		const value = parseJsonDraft(metadataDraft, "metadata")
		if (value === undefined) return undefined
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("metadata must be a JSON object")
		return Object.keys(value).length ? value as Record<string, unknown> : undefined
	}

	function parseJsonDraft(text: string, field: string): unknown {
		const trimmed = text.trim()
		if (!trimmed) return undefined
		try {
			return JSON.parse(trimmed)
		} catch (err) {
			throw new Error(`${field} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
		}
	}

	function saveSelected() {
		if (!selected) return
		editError = ""
		try {
			const content = contentDraft.trim()
			if (!content) throw new Error("content is required")
			void onSave({
				content,
				tags: parseTags(),
				metadata: parseMetadata(),
			})
		} catch (err) {
			editError = err instanceof Error ? err.message : String(err)
		}
	}

	function selectedMetadata(): Record<string, unknown> {
		return typeof selected?.metadata === "object" && selected.metadata !== null && !Array.isArray(selected.metadata)
			? selected.metadata as Record<string, unknown>
			: {}
	}

	function selectedLabel(): string {
		const metadata = selectedMetadata()
		for (const key of ["domain", "symbol", "kind"]) {
			const value = metadata[key]
			if (typeof value === "string" && value.trim()) return value.trim()
		}
		return "memory"
	}
</script>

<aside class="memory-detail">
	{#if selected}
			<div class="detail-top">
				<div>
					<span class="detail-id">{selected.id}</span>
					<strong>{selectedLabel()}</strong>
				</div>
				<div class="detail-actions">
					<button onclick={saveSelected} disabled={actionBusy !== ""}>{actionBusy === "save" ? "..." : "save"}</button>
					<button onclick={() => void onReinforce()} disabled={actionBusy !== ""}>{actionBusy === "reinforce" ? "..." : "reinforce"}</button>
					<button class="danger" onclick={() => void onDelete()} disabled={actionBusy !== ""}>{actionBusy === "delete" ? "..." : "delete"}</button>
				</div>
			</div>
			{#if actionError}<div class="memory-error">{actionError}</div>{/if}
			{#if editError}<div class="memory-error">{editError}</div>{/if}
			<label class="editor-block">
				<span>content</span>
				<textarea bind:value={contentDraft} rows="8" spellcheck="false"></textarea>
			</label>
			<div class="detail-grid">
				<div><span>created</span><strong>{formatTime(selected.created_at)}</strong></div>
			<div><span>updated</span><strong>{formatTime(selected.updated_at)}</strong></div>
			<div><span>last seen</span><strong>{formatTime(selected.last_seen_at)}</strong></div>
			<div><span>salience</span><strong>{selected.salience?.toFixed(4) ?? "unknown"}</strong></div>
			<div><span>decay</span><strong>{selected.decay_lambda?.toFixed(4) ?? "unknown"}</strong></div>
			<div><span>version</span><strong>{selected.version ?? "unknown"}</strong></div>
			</div>
			<label class="json-block editor-block">
				<span>tags</span>
				<textarea bind:value={tagsDraft} rows="6" spellcheck="false"></textarea>
			</label>
			<label class="json-block editor-block">
				<span>metadata</span>
				<textarea bind:value={metadataDraft} rows="12" spellcheck="false"></textarea>
			</label>
			<div class="json-block readonly-block">
				<span>raw tags</span>
				<pre>{jsonPreview(selected.tags)}</pre>
			</div>
		{:else}
			<div class="memory-empty">select a memory</div>
	{/if}
</aside>

<style>
	.memory-detail {
		min-height: 0;
		overflow: auto;
		padding: 0.75rem;
	}
	button {
		background: transparent;
		border: 1px solid #2c3a2c;
		border-radius: 6px;
		color: var(--text);
		cursor: pointer;
		font: inherit;
	}
	button:hover:not(:disabled) {
		background: #1c241c;
	}
	button:disabled {
		cursor: default;
		opacity: 0.45;
	}
	.detail-actions button {
		padding: 0.35rem 0.6rem;
	}
		.memory-error {
			padding: 0.6rem 0.75rem;
			margin-bottom: 0.55rem;
			color: #ff7b7b;
			border: 1px solid #3a2424;
		}
	.detail-top {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 0.75rem;
	}
	.detail-id {
		display: block;
		max-width: 100%;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.detail-actions {
		display: flex;
		flex-shrink: 0;
		gap: 0.45rem;
	}
	.detail-actions .danger {
		border-color: #5a2a2a;
		color: #ff9a9a;
	}
		.editor-block {
			display: block;
			margin-bottom: 0.75rem;
		}
		.editor-block textarea {
			width: 100%;
			min-width: 0;
			box-sizing: border-box;
			border: 1px solid #203020;
			border-radius: 6px;
			background: #0d120d;
			color: var(--text);
			font: inherit;
			line-height: 1.45;
			padding: 0.75rem;
			resize: vertical;
		}
	.detail-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 0.55rem;
		margin-bottom: 0.75rem;
	}
	.detail-grid > div,
	.json-block {
		min-width: 0;
		border: 1px solid #203020;
		padding: 0.55rem;
	}
		.detail-grid span,
		.json-block span,
		.editor-block > span {
			display: block;
			margin-bottom: 0.25rem;
		color: var(--muted);
		font-size: 0.72rem;
		overflow: hidden;
		text-overflow: ellipsis;
		text-transform: uppercase;
		white-space: nowrap;
	}
	strong {
		display: block;
		min-width: 0;
		color: #78d381;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
		.json-block {
			margin-bottom: 0.55rem;
		}
		.json-block pre {
			margin: 0;
			max-height: 180px;
		overflow: auto;
		color: #d7e6d7;
			white-space: pre-wrap;
			word-break: break-word;
		}
	.memory-empty {
		padding: 1.2rem;
		color: var(--muted);
		text-align: center;
	}
	@media (max-width: 900px) {
		.detail-grid {
			grid-template-columns: 1fr;
		}
	}
	@media (max-width: 520px) {
		.detail-top,
		.detail-actions {
			flex-direction: column;
		}
	}
</style>

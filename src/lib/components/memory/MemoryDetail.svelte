<script lang="ts">
	import {
		formatMemoryTime as formatTime,
		jsonPreview,
		memoryPointColor as pointColor,
		memoryScore as score,
		projectionPointMap,
		projectionRecord,
		selectedProjectionNeighbors,
		type MemoryRecord,
		type ProjectionData,
	} from "$lib/memory-view"

	let {
		selected,
		projection,
		actionBusy,
		actionError,
		onReinforce,
		onDelete,
		onSelect,
	} = $props<{
		selected: MemoryRecord | null
		projection: ProjectionData | null
		actionBusy: string
		actionError: string
		onReinforce: () => void | Promise<void>
		onDelete: () => void | Promise<void>
		onSelect: (memory: MemoryRecord) => void | Promise<void>
	}>()

	const pointsById = $derived(projectionPointMap(projection))
	const selectedPoint = $derived(selected ? pointsById.get(selected.id) ?? null : null)
	const selectedNeighbors = $derived(selectedProjectionNeighbors(selectedPoint, pointsById))
</script>

<aside class="memory-detail">
	{#if selected}
		<div class="detail-top">
			<div>
				<span class="detail-id">{selected.id}</span>
				<strong>{selected.primary_sector || "unknown sector"}</strong>
			</div>
			<div class="detail-actions">
				<button onclick={() => void onReinforce()} disabled={actionBusy !== ""}>{actionBusy === "reinforce" ? "..." : "reinforce"}</button>
				<button class="danger" onclick={() => void onDelete()} disabled={actionBusy !== ""}>{actionBusy === "delete" ? "..." : "delete"}</button>
			</div>
		</div>
		{#if actionError}<div class="memory-error">{actionError}</div>{/if}
		<pre class="memory-full">{selected.content}</pre>
		<div class="detail-grid">
			<div><span>created</span><strong>{formatTime(selected.created_at)}</strong></div>
			<div><span>updated</span><strong>{formatTime(selected.updated_at)}</strong></div>
			<div><span>last seen</span><strong>{formatTime(selected.last_seen_at)}</strong></div>
			<div><span>salience</span><strong>{selected.salience?.toFixed(4) ?? "unknown"}</strong></div>
			<div><span>decay</span><strong>{selected.decay_lambda?.toFixed(4) ?? "unknown"}</strong></div>
			<div><span>version</span><strong>{selected.version ?? "unknown"}</strong></div>
		</div>
		<div class="json-block">
			<span>tags</span>
			<pre>{jsonPreview(selected.tags)}</pre>
		</div>
		<div class="json-block">
			<span>metadata</span>
			<pre>{jsonPreview(selected.metadata)}</pre>
		</div>
		{#if selectedNeighbors.length}
			<div class="json-block">
				<span>nearest memories</span>
				<div class="neighbor-list">
					{#each selectedNeighbors as neighbor}
						<button type="button" onclick={() => void onSelect(projectionRecord(neighbor.point))}>
							<i style={`background: ${pointColor(neighbor.point)}`}></i>
							<span>{score(neighbor.score)}</span>
							<strong>{neighbor.point.content}</strong>
						</button>
					{/each}
				</div>
			</div>
		{/if}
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
		color: #ff7b7b;
		border-bottom: 1px solid #3a2424;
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
	.memory-full {
		margin: 0 0 0.75rem;
		padding: 0.75rem;
		border: 1px solid #203020;
		background: #0d120d;
		color: var(--text);
		white-space: pre-wrap;
		word-break: break-word;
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
	.json-block span {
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
	.neighbor-list {
		display: grid;
		gap: 0.35rem;
	}
	.neighbor-list button {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		width: 100%;
		min-width: 0;
		padding: 0.4rem;
		text-align: left;
	}
	.neighbor-list i {
		width: 0.65rem;
		height: 0.65rem;
		border-radius: 50%;
		box-shadow: 0 0 0 1px #0a0f0a;
	}
	.neighbor-list span {
		flex: 0 0 auto;
		color: var(--muted);
	}
	.neighbor-list strong {
		color: var(--text);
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

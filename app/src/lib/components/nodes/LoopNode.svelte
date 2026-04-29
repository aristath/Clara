<script lang="ts">
	import { Handle, Position } from "@xyflow/svelte"

	let {
		data,
	}: {
		data: {
			label: string
			stepId: string
			parseAs: string
			bodyNodeCount: number
			executionState?: "running" | "completed" | "skipped" | "error"
			executionOutput?: string
		}
	} = $props()
</script>

<div class="node loop-node" class:running={data.executionState === "running"} class:completed={data.executionState === "completed"} class:skipped={data.executionState === "skipped"} class:errored={data.executionState === "error"}>
	<Handle type="target" position={Position.Top} />
	<div class="header">
		<span class="icon">↻</span>
		<span class="label">{data.label}</span>
	</div>
	{#if data.executionState === "running"}
		<div class="status running-label">Iterating…</div>
	{:else if data.executionOutput}
		<div class="preview output">{data.executionOutput}</div>
	{:else}
		<div class="meta">
			{#if data.stepId}
				<span>← {data.stepId.slice(0, 8)}… output</span>
			{:else}
				<span class="empty">No source step</span>
			{/if}
			<span class="body-count">{data.bodyNodeCount} step{data.bodyNodeCount !== 1 ? "s" : ""} inside</span>
		</div>
	{/if}
	<div class="drill-hint">double-click to edit body</div>
	<Handle type="source" position={Position.Bottom} />
</div>

<style>
	.node {
		background: var(--surface);
		border: 1px solid #00bcd4;
		border-radius: 6px;
		padding: 0.6rem 0.8rem;
		min-width: 180px;
		max-width: 260px;
		font-family: monospace;
		font-size: 1.15rem;
		transition: border-color 0.2s;
	}

	.node:global(.selected) { border-color: #888; }
	.node.running   { border-color: #ff9800; animation: pulse 1.2s infinite; }
	.node.completed { border-color: var(--primary); }
	.node.skipped   { border-color: var(--border); opacity: 0.45; }
	.node.errored   { border-color: var(--error); }

	@keyframes pulse {
		0%, 100% { box-shadow: 0 0 0 0 rgba(255,152,0,0.4); }
		50%       { box-shadow: 0 0 0 4px rgba(255,152,0,0); }
	}

	.header {
		display: flex;
		align-items: center;
		gap: 0.3rem;
		margin-bottom: 0.3rem;
	}

	.icon  { color: #00bcd4; font-size: 1.55rem; line-height: 1; }
	.label { font-weight: bold; color: var(--text); font-size: 1.25rem; }

	.meta {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		color: var(--muted);
	}

	.empty { font-style: italic; }

	.body-count {
		font-size: 1.1rem;
		color: #00bcd4;
	}

	.preview.output { color: var(--text); }

	.status.running-label { color: #ff9800; font-size: 0.7rem; font-style: italic; }

	.drill-hint {
		margin-top: 0.4rem;
		font-size: 1rem;
		color: var(--muted);
		font-style: italic;
		border-top: 1px solid var(--border);
		padding-top: 0.3rem;
	}
</style>

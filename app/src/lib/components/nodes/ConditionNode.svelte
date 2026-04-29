<script lang="ts">
	import { Handle, Position } from "@xyflow/svelte"

	let {
		data,
	}: {
		data: {
			label: string
			question: string
			executionState?: "running" | "completed" | "skipped" | "error"
			executionOutput?: string
		}
	} = $props()
</script>

<div class="node condition-node" class:running={data.executionState === "running"} class:completed={data.executionState === "completed"} class:skipped={data.executionState === "skipped"} class:errored={data.executionState === "error"}>
	<Handle type="target" position={Position.Top} />
	<div class="label">{data.label}</div>
	{#if data.executionState === "running"}
		<div class="status running-label">Evaluating…</div>
	{:else if data.executionOutput}
		<div class="preview output">→ {data.executionOutput}</div>
	{:else if data.question}
		<div class="preview">{data.question.slice(0, 80)}{data.question.length > 80 ? "…" : ""}</div>
	{:else}
		<div class="preview empty">No question yet</div>
	{/if}
	<div class="handles">
		<span class="handle-label true">yes</span>
		<span class="handle-label false">no</span>
	</div>
	<Handle type="source" position={Position.Bottom} id="true"  style="left: 28%" />
	<Handle type="source" position={Position.Bottom} id="false" style="left: 72%" />
</div>

<style>
	.node {
		background: var(--surface);
		border: 1px solid #7c4dff;
		border-radius: 6px;
		padding: 0.6rem 0.8rem;
		min-width: 180px;
		max-width: 260px;
		font-family: monospace;
		font-size: 0.75rem;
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

	.label {
		font-weight: bold;
		color: var(--text);
		margin-bottom: 0.3rem;
		font-size: 0.8rem;
	}

	.preview { color: var(--muted); line-height: 1.4; white-space: pre-wrap; word-break: break-word; }
	.preview.empty  { font-style: italic; }
	.preview.output { color: var(--text); }

	.status.running-label { color: #ff9800; font-size: 0.7rem; font-style: italic; }

	.handles {
		display: flex;
		justify-content: space-between;
		margin-top: 0.5rem;
		padding: 0 0.25rem;
	}

	.handle-label        { font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.06em; }
	.handle-label.true   { color: var(--primary); }
	.handle-label.false  { color: var(--error); }
</style>

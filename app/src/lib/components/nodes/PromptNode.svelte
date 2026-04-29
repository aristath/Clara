<script lang="ts">
	import { Handle, Position } from "@xyflow/svelte"

	let {
		data,
	}: {
		data: {
			label: string
			prompt: string
			executionState?: "running" | "completed" | "skipped" | "error"
			executionOutput?: string
		}
	} = $props()
</script>

<div class="node prompt-node" class:running={data.executionState === "running"} class:completed={data.executionState === "completed"} class:skipped={data.executionState === "skipped"} class:errored={data.executionState === "error"}>
	<Handle type="target" position={Position.Top} />
	<div class="label">{data.label}</div>
	{#if data.executionState === "running"}
		<div class="status running-label">Running…</div>
	{:else if data.executionOutput}
		<div class="preview output">{data.executionOutput.slice(0, 120)}{data.executionOutput.length > 120 ? "…" : ""}</div>
	{:else if data.prompt}
		<div class="preview">{data.prompt.slice(0, 80)}{data.prompt.length > 80 ? "…" : ""}</div>
	{:else}
		<div class="preview empty">No prompt yet</div>
	{/if}
	<Handle type="source" position={Position.Bottom} />
</div>

<style>
	.node {
		background: var(--surface);
		border: 1px solid var(--border);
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

	.label {
		font-weight: bold;
		color: var(--text);
		margin-bottom: 0.3rem;
		font-size: 1.25rem;
	}

	.preview {
		color: var(--muted);
		line-height: 1.4;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.preview.empty  { font-style: italic; }
	.preview.output { color: var(--text); }

	.status.running-label {
		color: #ff9800;
		font-size: 1.1rem;
		font-style: italic;
	}
</style>

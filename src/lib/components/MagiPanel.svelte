<script lang="ts">
	import { magiStore } from "$lib/store/magi"

	let open = $state(false)

	$effect(() => {
		if ($magiStore) open = true
	})
</script>

<div class="magi-panel" class:open>
	<button class="magi-header" onclick={() => (open = !open)}>
		<span class="magi-title">MAGI▲</span>
		{#if $magiStore}
			<span class="magi-meta">{$magiStore.label} - {new Date($magiStore.timestamp).toLocaleTimeString()}</span>
		{/if}
		<span class="magi-toggle">{open ? '▼' : '▲'}</span>
	</button>
	{#if open}
		<div class="magi-body">
			{#if $magiStore}
				<pre class="magi-output">{$magiStore.output}</pre>
			{:else}
				<span class="magi-empty">no MAGI output yet</span>
			{/if}
		</div>
	{/if}
</div>

<style>
	.magi-panel {
		grid-column: 2;
		grid-row: 2;
		border-top: 1px solid #1a4a1a;
		background: #0a0a0a;
		font-family: monospace;
		flex-shrink: 0;
	}

	@media (max-width: 768px) {
		.magi-panel {
			grid-column: 1;
			grid-row: 3;
		}
	}

	.magi-header {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.3rem 0.75rem;
		width: 100%;
		background: transparent;
		border: none;
		color: #33ff33;
		font-family: monospace;
		font-size: 1rem;
		cursor: pointer;
		text-align: left;
	}

	.magi-header:hover { background: #0d0d0d; }

	.magi-title { font-weight: bold; color: #33ff33; flex-shrink: 0; }
	.magi-meta  { color: #1a6a1a; font-size: 0.85rem; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.magi-toggle { color: #1a6a1a; flex-shrink: 0; }

	.magi-body {
		max-height: 260px;
		overflow-y: auto;
		border-top: 1px solid #1a4a1a;
	}

	.magi-output {
		margin: 0;
		padding: 0.75rem;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.85rem;
		white-space: pre-wrap;
		word-break: break-word;
		line-height: 1.5;
	}

	.magi-empty {
		display: block;
		padding: 0.75rem;
		color: #1a4a1a;
		font-family: monospace;
		font-size: 0.85rem;
	}
</style>

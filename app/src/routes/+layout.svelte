<script lang="ts">
	import favicon from "$lib/assets/favicon.svg"

	let { children } = $props()
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
</svelte:head>

{@render children()}

<style>
	:global(*, *::before, *::after) {
		box-sizing: border-box;
		margin: 0;
		padding: 0;
	}

	:global(:root) {
		--bg: #0f0f0f;
		--surface: #1a1a1a;
		--border: #2a2a2a;
		--text: #e0e0e0;
		--muted: #666;
		--primary: #4caf50;
		--error: #f44336;

		color-scheme: dark;
	}

	:global(html, body) {
		height: 100%;
		background: var(--bg);
		color: var(--text);
		font-family: monospace;
		font-size: 14px;
	}
</style>

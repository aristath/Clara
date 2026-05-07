<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"

	let vncUrl = $state("")
	let error = $state("")

	onMount(() => {
		if (typeof location === "undefined") return
		void loadVncConfig()
	})

	async function loadVncConfig() {
		error = ""
		try {
			const res = await fetch("/api/vnc")
			if (!res.ok) throw new Error(await res.text())
			const config = await res.json()
			const port = Number(config.port || 6080)
			const base = `${location.protocol}//${location.hostname}:${port}`
			vncUrl = `${base}${config.path || "/vnc.html"}?autoconnect=1&resize=scale&quality=6&compression=1`
		} catch (err: unknown) {
			error = errorMessage(err, "Failed to load VNC configuration")
		}
	}
</script>

<div class="vnc-panel">
	{#if error}
		<div class="vnc-error">{error}</div>
	{/if}

	<section class="vnc-frame">
		{#if vncUrl}
			<iframe
				title="RPi VNC"
				src={vncUrl}
				allow="clipboard-read; clipboard-write"
			></iframe>
		{:else if !error}
			<div class="empty">connecting</div>
		{/if}
	</section>
</div>

<style>
	.vnc-panel {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		height: 100%;
		background: #050705;
	}

	.vnc-error {
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid #5a3030;
		color: #f0b6b6;
		font-family: monospace;
		font-size: 0.85rem;
	}

	.vnc-frame {
		flex: 1;
		min-width: 0;
		min-height: 0;
		background: #050705;
	}

	iframe {
		width: 100%;
		height: 100%;
		border: 0;
		background: #050705;
	}

	.empty {
		display: grid;
		place-items: center;
		height: 100%;
		color: var(--muted);
		font-family: monospace;
	}
</style>

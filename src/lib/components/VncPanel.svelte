<script lang="ts">
	let vncUrl = $state("")
	let error = $state("")
	let frameKey = $state(0)

	$effect(() => {
		if (typeof location === "undefined") return
		void loadVncConfig()
	})

	async function loadVncConfig() {
		error = ""
		try {
			const res = await fetch("/api/browser/vnc")
			if (!res.ok) throw new Error(await res.text())
			const config = await res.json()
			const port = Number(config.port || 6080)
			const base = `${location.protocol}//${location.hostname}:${port}`
			vncUrl = `${base}${config.path || "/vnc.html"}?autoconnect=1&resize=scale&quality=6&compression=1`
		} catch (err: any) {
			error = err.message || "Failed to load VNC configuration"
		}
	}

	function reloadFrame() {
		frameKey += 1
	}
</script>

<div class="vnc-panel">
	<header class="vnc-toolbar">
		<div>
			<h1>VNC</h1>
			<span>RPi virtual desktop</span>
		</div>
		<div class="vnc-actions">
			<button onclick={reloadFrame}>reload</button>
			{#if vncUrl}
				<a href={vncUrl} target="_blank" rel="noreferrer">open tab</a>
			{/if}
		</div>
	</header>

	{#if error}
		<div class="vnc-error">{error}</div>
	{/if}

	<section class="vnc-frame">
		{#if vncUrl}
			{#key frameKey}
				<iframe
					title="RPi VNC"
					src={vncUrl}
					allow="clipboard-read; clipboard-write"
				></iframe>
			{/key}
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

	.vnc-toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.65rem 0.75rem;
		border-bottom: 1px solid var(--border);
		background: #111511;
	}

	h1 {
		margin: 0;
		color: #dff6df;
		font-size: 0.95rem;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	.vnc-toolbar span {
		display: block;
		margin-top: 0.15rem;
		color: var(--muted);
		font-family: monospace;
		font-size: 0.75rem;
	}

	.vnc-actions {
		display: flex;
		gap: 0.45rem;
	}

	button,
	a {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		height: 34px;
		border: 1px solid #315031;
		border-radius: 6px;
		background: #172017;
		color: #dff6df;
		cursor: pointer;
		font-family: monospace;
		font-size: 0.85rem;
		padding: 0 0.75rem;
		text-decoration: none;
	}

	button:hover,
	a:hover {
		border-color: #78d381;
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

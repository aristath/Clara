<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"

	type BrowserObservation = {
		url: string
		title: string
		text: string
		elements: Array<{ ref: string; role: string; label: string }>
	}

	let url = $state("https://")
	let loading = $state(false)
	let error = $state("")
	let observation: BrowserObservation | null = $state(null)
	let vncUrl = $state("")
	let frameKey = $state(0)

	onMount(() => {
		if (typeof location === "undefined") return
		void loadVncConfig()
	})

	async function loadVncConfig() {
		const res = await fetch("/api/browser/vnc")
		if (!res.ok) return
		const config = await res.json()
		const port = Number(config.port || 6080)
		const base = `${location.protocol}//${location.hostname}:${port}`
		vncUrl = `${base}${config.path || "/vnc.html"}?autoconnect=1&resize=scale&quality=6&compression=1`
	}

	async function openUrl() {
		const target = url.trim()
		if (!/^https?:\/\//i.test(target)) {
			error = "Enter an absolute http(s) URL."
			return
		}
		loading = true
		error = ""
		try {
			const res = await fetch("/api/browser/open", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ url: target }),
			})
			if (!res.ok) throw new Error(await res.text())
			const next: BrowserObservation = await res.json()
			observation = next
			url = next.url || target
		} catch (err: unknown) {
			error = errorMessage(err, "Browser open failed")
		} finally {
			loading = false
		}
	}

	async function observe() {
		loading = true
		error = ""
		try {
			const res = await fetch("/api/browser/observe")
			if (!res.ok) throw new Error(await res.text())
			const next: BrowserObservation = await res.json()
			observation = next
			url = next.url || url
		} catch (err: unknown) {
			error = errorMessage(err, "Browser observe failed")
		} finally {
			loading = false
		}
	}

	async function closeBrowser() {
		loading = true
		error = ""
		try {
			const res = await fetch("/api/browser/close", { method: "POST" })
			if (!res.ok) throw new Error(await res.text())
			observation = null
			frameKey += 1
		} catch (err: unknown) {
			error = errorMessage(err, "Browser close failed")
		} finally {
			loading = false
		}
	}

	function reloadVnc() {
		frameKey += 1
	}
</script>

<div class="browser-panel">
	<header class="browser-toolbar">
		<div class="address">
			<input
				aria-label="Browser URL"
				bind:value={url}
				onkeydown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault()
						void openUrl()
					}
				}}
			/>
			<button onclick={openUrl} disabled={loading}>{loading ? "opening" : "open"}</button>
		</div>
		<div class="actions">
			<button onclick={observe} disabled={loading}>observe</button>
			<button onclick={reloadVnc}>reload view</button>
			<button class="danger" onclick={closeBrowser} disabled={loading}>close</button>
		</div>
	</header>

	{#if error}
		<div class="browser-error">{error}</div>
	{/if}

	<div class="browser-main">
		<section class="vnc-frame">
			{#if vncUrl}
					{#key frameKey}
						<iframe
							title="Clara browser VNC"
							src={vncUrl}
							allow="clipboard-read; clipboard-write"
						></iframe>
				{/key}
			{:else}
				<div class="empty">VNC bridge is not configured.</div>
			{/if}
		</section>

		<aside class="browser-state">
			<h2>Page</h2>
			{#if observation}
				<dl>
					<dt>title</dt>
					<dd>{observation.title || "untitled"}</dd>
					<dt>url</dt>
					<dd>{observation.url}</dd>
				</dl>
				<h3>Elements</h3>
				<div class="element-list">
					{#each observation.elements.slice(0, 24) as element}
						<div>
							<span>[{element.ref}] {element.role}</span>
							<strong>{element.label || "unlabeled"}</strong>
						</div>
					{/each}
				</div>
			{:else}
				<p>Open or observe a page to show CDP state.</p>
			{/if}
		</aside>
	</div>
</div>

<style>
	.browser-panel {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		height: 100%;
		background: #0b0e0b;
	}

	.browser-toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.65rem;
		border-bottom: 1px solid var(--border);
		background: #111511;
	}

	.address {
		display: flex;
		flex: 1;
		min-width: 0;
		gap: 0.5rem;
	}

	input {
		flex: 1;
		min-width: 0;
		height: 36px;
		border: 1px solid #284328;
		border-radius: 6px;
		background: #080c08;
		color: var(--text);
		font-family: monospace;
		padding: 0 0.65rem;
	}

	button {
		height: 36px;
		border: 1px solid #315031;
		border-radius: 6px;
		background: #172017;
		color: #dff6df;
		cursor: pointer;
		font-family: monospace;
		padding: 0 0.75rem;
	}

	button:hover:not(:disabled) {
		border-color: #78d381;
	}

	button:disabled {
		cursor: default;
		opacity: 0.5;
	}

	button.danger {
		border-color: #5a3030;
		color: #f0b6b6;
	}

	.actions {
		display: flex;
		gap: 0.45rem;
	}

	.browser-error {
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid #5a3030;
		color: #f0b6b6;
		font-family: monospace;
		font-size: 0.85rem;
	}

	.browser-main {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 280px;
		flex: 1;
		min-height: 0;
	}

	.vnc-frame {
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

	.browser-state {
		min-width: 0;
		overflow: auto;
		border-left: 1px solid var(--border);
		background: #101410;
		padding: 0.75rem;
		font-family: monospace;
	}

	h2,
	h3 {
		margin: 0 0 0.6rem;
		color: #dff6df;
		font-size: 0.85rem;
		text-transform: uppercase;
	}

	h3 {
		margin-top: 1rem;
	}

	dl {
		display: grid;
		gap: 0.35rem;
		margin: 0;
	}

	dt {
		color: #6f8b6f;
		font-size: 0.7rem;
		text-transform: uppercase;
	}

	dd {
		margin: 0;
		overflow-wrap: anywhere;
		color: var(--text);
		font-size: 0.78rem;
	}

	.browser-state p {
		color: var(--muted);
		font-size: 0.8rem;
		line-height: 1.4;
	}

	.element-list {
		display: grid;
		gap: 0.45rem;
	}

	.element-list div {
		display: grid;
		gap: 0.15rem;
		padding-bottom: 0.45rem;
		border-bottom: 1px solid #1f2a1f;
	}

	.element-list span {
		color: #78d381;
		font-size: 0.72rem;
	}

	.element-list strong {
		color: var(--text);
		font-size: 0.78rem;
		font-weight: normal;
		overflow-wrap: anywhere;
	}

	@media (max-width: 900px) {
		.browser-toolbar {
			align-items: stretch;
			flex-direction: column;
		}

		.actions {
			overflow-x: auto;
		}

		.browser-main {
			grid-template-columns: 1fr;
		}

		.browser-state {
			display: none;
		}
	}
</style>

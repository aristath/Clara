<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"
	import type { Asset } from "$lib/types/chat"

	let assets = $state<Asset[]>([])
	let loading = $state(false)
	let error = $state("")
	let copiedId = $state<string | null>(null)

	onMount(() => {
		void refresh()
	})

	async function refresh() {
		loading = true
		error = ""
		try {
			const res = await fetch("/api/assets?limit=100")
			if (!res.ok) throw new Error(await res.text())
			assets = await res.json()
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			loading = false
		}
	}

	async function copyMarkdown(asset: Asset) {
		const markdown = asset.mimeType.startsWith("image/")
			? `![${asset.filename}](${asset.url})`
			: `[${asset.filename}](${asset.url})`
		await navigator.clipboard.writeText(markdown)
		copiedId = asset.id
		setTimeout(() => {
			if (copiedId === asset.id) copiedId = null
		}, 1500)
	}
</script>

<section class="artifacts">
	<div class="artifacts-head">
		<span>artifacts</span>
		<button onclick={refresh} disabled={loading}>{loading ? "…" : "refresh"}</button>
	</div>
	{#if error}
		<div class="artifact-error">{error}</div>
	{:else if assets.length === 0}
		<div class="artifact-empty">no assets yet</div>
	{:else}
		<div class="artifact-grid">
			{#each assets as asset}
				<div class="artifact-card">
					<a class="artifact-link" href={asset.url} target="_blank" rel="noreferrer">
						{#if asset.mimeType.startsWith("image/")}
							<img src={asset.url} alt={asset.filename} loading="lazy" />
						{/if}
						<span class="artifact-name">{asset.filename}</span>
						<span class="artifact-meta">{asset.mimeType} · {Math.round(asset.sizeBytes / 1024)} KB{asset.width && asset.height ? ` · ${asset.width}x${asset.height}` : ""}</span>
					</a>
					<button class="copy-btn" onclick={() => copyMarkdown(asset)}>{copiedId === asset.id ? "copied" : "copy md"}</button>
				</div>
			{/each}
		</div>
	{/if}
</section>

<style>
	.artifacts {
		border-top: 1px solid #3b3146;
		background: var(--surface);
		font-family: monospace;
	}
	.artifacts-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.45rem 0.75rem;
		border-bottom: 1px solid #3b3146;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}
	.artifacts-head button {
		background: transparent;
		border: 1px solid #3b3146;
		color: var(--text);
		padding: 0.2rem 0.45rem;
		cursor: pointer;
	}
	.artifact-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
		gap: 0.6rem;
		max-height: 45vh;
		overflow: auto;
		padding: 0.75rem;
	}
	.artifact-card {
		border: 1px solid #2b2235;
		min-width: 0;
		padding: 0.45rem;
	}
	.artifact-card:hover { background: #120d17; }
	.artifact-link {
		color: var(--text);
		text-decoration: none;
		min-width: 0;
		display: block;
	}
	.copy-btn {
		width: 100%;
		margin-top: 0.4rem;
		background: transparent;
		border: 1px solid #3b3146;
		color: var(--text);
		padding: 0.2rem 0.35rem;
		cursor: pointer;
	}
	img {
		width: 100%;
		aspect-ratio: 4 / 3;
		object-fit: cover;
		display: block;
		margin-bottom: 0.4rem;
		background: #050505;
	}
	.artifact-name,
	.artifact-meta {
		display: block;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.artifact-name { font-size: 0.82rem; }
	.artifact-meta { color: var(--muted); font-size: 0.72rem; margin-top: 0.15rem; }
	.artifact-empty,
	.artifact-error { padding: 0.75rem; color: var(--muted); }
	.artifact-error { color: #ff7b7b; }
</style>

<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"
	import MemoryDetail from "$lib/components/memory/MemoryDetail.svelte"
	import MemoryMap from "$lib/components/memory/MemoryMap.svelte"
	import {
		formatMemoryTime as formatTime,
		memoryPercent as percent,
		memorySectors as sectors,
		projectionPointMap,
		projectionRecord,
		shortMemoryId as shortId,
		type MemoryRecord,
		type MemoryStats,
		type ProjectionData,
	} from "$lib/memory-view"

	let stats = $state<MemoryStats | null>(null)
	let memories = $state<MemoryRecord[]>([])
	let projection = $state<ProjectionData | null>(null)
	let selected = $state<MemoryRecord | null>(null)
	let total = $state(0)
	let source = $state("memory")
	let query = $state("")
	let sector = $state("")
	let offset = $state(0)
	let limit = $state(25)
	let loading = $state(false)
	let statsLoading = $state(false)
	let projectionLoading = $state(false)
	let error = $state("")
	let actionError = $state("")
	let actionBusy = $state("")

	const page = $derived(Math.floor(offset / limit) + 1)
	const maxPage = $derived(Math.max(1, Math.ceil(total / limit)))
	const topSector = $derived(Object.entries(stats?.sectorCounts ?? {}).sort((a, b) => b[1] - a[1])[0] ?? null)
	const pointsById = $derived(projectionPointMap(projection))
	const sectorOptions = $derived([
		"",
		...new Set([
			...Object.keys(stats?.sectorCounts ?? {}),
			...sectors.slice(1),
		]),
	])

	onMount(() => {
		void refresh()
	})

	async function refresh() {
		await Promise.all([loadStats(), loadMemories(), loadProjection()])
	}

	async function loadStats() {
		statsLoading = true
		try {
			const res = await fetch("/api/memory/stats")
			if (!res.ok) throw new Error(await res.text())
			stats = await res.json()
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			statsLoading = false
		}
	}

	async function loadMemories(nextOffset = offset) {
		loading = true
		error = ""
		try {
			const params = new URLSearchParams({
				limit: String(limit),
				offset: String(nextOffset),
			})
			if (query.trim()) params.set("q", query.trim())
			if (sector) params.set("sector", sector)
			const res = await fetch(`/api/memory/memories?${params}`)
			if (!res.ok) throw new Error(await res.text())
			const data = await res.json()
			memories = data.items ?? []
			total = data.total ?? memories.length
			source = data.source ?? "memory"
			offset = nextOffset
			if (selected && !memories.some((memory) => memory.id === selected?.id)) selected = memories[0] ?? null
			if (!selected && memories[0]) selected = memories[0]
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			loading = false
		}
	}

	async function loadProjection() {
		projectionLoading = true
		try {
			const res = await fetch("/api/memory/projection")
			if (!res.ok) throw new Error(await res.text())
			projection = await res.json()
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			projectionLoading = false
		}
	}

	function submitSearch() {
		offset = 0
		selected = null
		void loadMemories(0)
	}

	function clearSearch() {
		query = ""
		sector = ""
		offset = 0
		selected = null
		void loadMemories(0)
	}

	async function selectMemory(memory: MemoryRecord) {
		selected = memory
		actionError = ""
		try {
			const res = await fetch(`/api/memory/memories/${encodeURIComponent(memory.id)}`)
			if (!res.ok) return
			selected = await res.json()
		} catch {}
	}

	async function reinforceSelected() {
		if (!selected) return
		const selectedId = selected.id
		actionBusy = "reinforce"
		actionError = ""
		try {
			const res = await fetch(`/api/memory/memories/${encodeURIComponent(selectedId)}/reinforce`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ boost: 0.05 }),
			})
			if (!res.ok) throw new Error(await res.text())
			await refresh()
			const refreshed = memories.find((memory) => memory.id === selectedId)
			const projected = pointsById.get(selectedId)
			if (refreshed) await selectMemory(refreshed)
			else if (projected) await selectMemory(projectionRecord(projected))
		} catch (err: unknown) {
			actionError = errorMessage(err)
		} finally {
			actionBusy = ""
		}
	}

	async function deleteSelected() {
		if (!selected) return
		if (!confirm("Delete this memory record?")) return
		const id = selected.id
		actionBusy = "delete"
		actionError = ""
		try {
			const res = await fetch(`/api/memory/memories/${encodeURIComponent(id)}`, { method: "DELETE" })
			if (!res.ok) throw new Error(await res.text())
			selected = null
			projection = projection
				? {
					...projection,
					items: projection.items
						.filter((point) => point.id !== id)
						.map((point) => ({
							...point,
							neighbors: point.neighbors.filter((neighbor) => neighbor.id !== id),
						})),
				}
				: null
			await refresh()
		} catch (err: unknown) {
			actionError = errorMessage(err)
		} finally {
			actionBusy = ""
		}
	}
</script>

<section class="memory-panel">
	<div class="memory-head">
		<div>
			<span>memory</span>
			<small>{stats?.baseUrl ?? stats?.dbPath ?? "loading memory store"}</small>
		</div>
		<button onclick={refresh} disabled={loading || statsLoading}>{loading || statsLoading ? "…" : "refresh"}</button>
	</div>

	{#if error}
		<div class="memory-error">{error}</div>
	{/if}

	<div class="stats-grid">
		<div>
			<span class="label">Memories</span>
			<strong>{stats?.totalMemories ?? "…"}</strong>
			<small>{stats?.recentMemories ?? 0} added in 24h</small>
		</div>
		<div>
			<span class="label">Dominant Sector</span>
			<strong>{topSector?.[0] ?? "none"}</strong>
			<small>{topSector?.[1] ?? 0} records</small>
		</div>
		<div>
			<span class="label">Salience</span>
			<strong>{stats?.avgSalience ?? "…"}</strong>
			<small>{stats?.decayStats?.minSalience ?? "?"} min · {stats?.decayStats?.maxSalience ?? "?"} max</small>
		</div>
		<div>
			<span class="label">Backend</span>
			<strong>{stats?.source ?? source}</strong>
			<small>{stats?.baseUrl ?? stats?.dbPath ?? "configured memory store"}</small>
		</div>
	</div>

	<div class="sector-strip">
		{#each Object.entries(stats?.sectorCounts ?? {}) as [name, count]}
			<button class:active={sector === name} onclick={() => { sector = name; submitSearch() }}>
				<span>{name}</span>
				<strong>{count}</strong>
			</button>
		{/each}
	</div>

	<MemoryMap
		{projection}
		{query}
		{sector}
		{selected}
		{stats}
		{projectionLoading}
		onSelect={(memory) => void selectMemory(memory)}
	/>

	<form class="memory-toolbar" onsubmit={(event) => { event.preventDefault(); submitSearch() }}>
		<input bind:value={query} placeholder="Search memories" />
		<select bind:value={sector} onchange={submitSearch}>
			{#each sectorOptions as option}
				<option value={option}>{option || "all sectors"}</option>
			{/each}
		</select>
		<button type="submit" disabled={loading}>{loading ? "…" : "search"}</button>
		<button type="button" onclick={clearSearch}>clear</button>
	</form>

	<div class="memory-grid">
		<div class="memory-list">
			<div class="list-meta">
				<span>{total} result{total === 1 ? "" : "s"} · {source}</span>
				<span>page {page}/{maxPage}</span>
			</div>
			{#each memories as memory}
				<button class="memory-row" class:selected={selected?.id === memory.id} onclick={() => selectMemory(memory)}>
					<span class="sector {memory.primary_sector}">{memory.primary_sector || "unknown"}</span>
					<span class="memory-content">{memory.content}</span>
					<span class="memory-meta">{shortId(memory.id)} · {percent(memory.salience)} salience · {formatTime(memory.updated_at ?? memory.created_at)}</span>
				</button>
			{/each}
			{#if memories.length === 0}
				<div class="memory-empty">no memories matched</div>
			{/if}
			<div class="pager">
				<button onclick={() => loadMemories(Math.max(0, offset - limit))} disabled={offset === 0 || loading}>prev</button>
				<button onclick={() => loadMemories(offset + limit)} disabled={offset + limit >= total || loading || query.trim() !== ""}>next</button>
			</div>
		</div>

		<MemoryDetail
			{selected}
			{projection}
			{actionBusy}
			{actionError}
			onReinforce={() => void reinforceSelected()}
			onDelete={() => void deleteSelected()}
			onSelect={(memory) => void selectMemory(memory)}
		/>
	</div>
</section>

<style>
	.memory-panel {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		background: var(--surface);
		font-family: monospace;
	}
	.memory-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.55rem 0.75rem;
		border-bottom: 1px solid #2c3a2c;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}
	.memory-head small {
		display: block;
		max-width: min(60vw, 760px);
		margin-top: 0.15rem;
		overflow: hidden;
		color: #687868;
		text-overflow: ellipsis;
		text-transform: none;
		letter-spacing: 0;
		white-space: nowrap;
	}
	button,
	input,
	select {
		font: inherit;
	}
	button {
		background: transparent;
		border: 1px solid #2c3a2c;
		color: var(--text);
		cursor: pointer;
		border-radius: 6px;
	}
	button:hover:not(:disabled) {
		background: #1c241c;
	}
	button:disabled {
		cursor: default;
		opacity: 0.45;
	}
	.memory-head button,
	.memory-toolbar button,
	.pager button {
		padding: 0.35rem 0.6rem;
	}
	.memory-error {
		padding: 0.6rem 0.75rem;
		color: #ff7b7b;
		border-bottom: 1px solid #3a2424;
	}
	.stats-grid {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 0.6rem;
		padding: 0.75rem;
	}
	.stats-grid > div {
		min-width: 0;
		border: 1px solid #203020;
		padding: 0.55rem;
	}
	.label,
	small {
		display: block;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.label {
		margin-bottom: 0.25rem;
		font-size: 0.72rem;
		text-transform: uppercase;
	}
	strong {
		display: block;
		color: #78d381;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.sector-strip {
		display: flex;
		gap: 0.45rem;
		padding: 0 0.75rem 0.75rem;
		overflow-x: auto;
	}
	.sector-strip button {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.35rem 0.55rem;
		white-space: nowrap;
	}
	.sector-strip button.active {
		background: #203024;
		border-color: #78d381;
	}
	.sector-strip strong {
		color: #9ab89a;
	}
	.memory-toolbar {
		display: grid;
		grid-template-columns: minmax(120px, 1fr) minmax(130px, 180px) auto auto;
		gap: 0.45rem;
		padding: 0.75rem;
		border-top: 1px solid #1d291d;
		border-bottom: 1px solid #1d291d;
	}
	input,
	select {
		min-width: 0;
		background: #101510;
		border: 1px solid #2c3a2c;
		border-radius: 6px;
		color: var(--text);
		padding: 0.45rem 0.55rem;
	}
	.memory-grid {
		display: grid;
		grid-template-columns: minmax(280px, 0.42fr) minmax(0, 0.58fr);
		flex: 1;
		min-height: 0;
	}
	.memory-list {
		min-height: 0;
		overflow: auto;
	}
	.memory-list {
		border-right: 1px solid #1d291d;
	}
	.list-meta,
	.pager {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.45rem 0.6rem;
		color: var(--muted);
		border-bottom: 1px solid #172317;
	}
	.memory-row {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: 0.2rem 0.5rem;
		width: 100%;
		border: 0;
		border-bottom: 1px solid #172317;
		border-radius: 0;
		padding: 0.5rem 0.6rem;
		text-align: left;
	}
	.memory-row.selected {
		background: #17251b;
	}
	.sector {
		align-self: start;
		padding: 0.1rem 0.35rem;
		border: 1px solid #314731;
		border-radius: 5px;
		color: #9ac89a;
		font-size: 0.72rem;
	}
	.memory-content,
	.memory-meta {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.memory-content {
		color: var(--text);
	}
	.memory-meta {
		grid-column: 2;
		color: #687868;
		font-size: 0.75rem;
	}
	.memory-empty {
		padding: 1.2rem;
		color: var(--muted);
		text-align: center;
	}
	.pager {
		position: sticky;
		bottom: 0;
		background: var(--surface);
		border-top: 1px solid #172317;
	}
	@media (max-width: 900px) {
		.stats-grid,
		.memory-grid {
			grid-template-columns: 1fr;
		}
		.memory-list {
			border-right: 0;
			border-bottom: 1px solid #1d291d;
			max-height: 45vh;
		}
		.memory-toolbar {
			grid-template-columns: 1fr 1fr;
		}
	}
	@media (max-width: 520px) {
		.stats-grid,
		.memory-toolbar {
			grid-template-columns: 1fr;
		}
	}
</style>

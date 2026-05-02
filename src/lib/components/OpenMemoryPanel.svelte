<script lang="ts">
	interface MemoryRecord {
		id: string
		content: string
		primary_sector: string
		tags: unknown
		metadata: unknown
		created_at: number | null
		updated_at: number | null
		last_seen_at: number | null
		salience: number | null
		decay_lambda: number | null
		version: number | null
		score?: number | null
	}

	interface MemoryStats {
		totalMemories: number
		recentMemories: number
		sectorCounts: Record<string, number>
		avgSalience: string
		decayStats: {
			total: number
			avgLambda: string
			minSalience: string
			maxSalience: string
		}
		source: "api" | "sqlite"
		baseUrl: string
		dbPath: string
		system?: { uptime?: { seconds: number; days: number; hours: number }; heapUsed?: number }
		config?: Record<string, unknown>
	}

	interface ProjectionNeighbor {
		id: string
		score: number
	}

	interface ProjectionPoint {
		id: string
		content: string
		primary_sector: string
		tags: unknown
		created_at: number | null
		updated_at: number | null
		last_seen_at: number | null
		salience: number | null
		x: number
		y: number
		neighbors: ProjectionNeighbor[]
	}

	interface ProjectionData {
		items: ProjectionPoint[]
		source: "sqlite"
		method: "pca"
		dimensions: number
		generatedAt: number
	}

	interface SelectedNeighbor extends ProjectionNeighbor {
		point: ProjectionPoint
	}

	const sectors = ["", "semantic", "procedural", "reflective", "episodic", "emotional"]
	const sectorColors: Record<string, string> = {
		semantic: "#6cc6ff",
		procedural: "#f2c14e",
		reflective: "#b892ff",
		episodic: "#64d990",
		emotional: "#ff7aa8",
		unknown: "#9aa89a",
	}
	const minMapZoom = 1
	const maxMapZoom = 8
	const mapZoomStep = 1.25

	let stats = $state<MemoryStats | null>(null)
	let memories = $state<MemoryRecord[]>([])
	let projection = $state<ProjectionData | null>(null)
	let selected = $state<MemoryRecord | null>(null)
	let total = $state(0)
	let source = $state<"api" | "sqlite">("sqlite")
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
	let hoveredPoint = $state<string | null>(null)
	let mapZoom = $state(1)
	let mapPanX = $state(0)
	let mapPanY = $state(0)
	let suppressMapPointClick = false
	let mapDrag:
		| {
			pointerId: number
			startX: number
			startY: number
			startPanX: number
			startPanY: number
			moved: boolean
		}
		| null = $state(null)

	const page = $derived(Math.floor(offset / limit) + 1)
	const maxPage = $derived(Math.max(1, Math.ceil(total / limit)))
	const topSector = $derived(Object.entries(stats?.sectorCounts ?? {}).sort((a, b) => b[1] - a[1])[0] ?? null)
	const pointsById = $derived(new Map((projection?.items ?? []).map((point) => [point.id, point])))
	const mapPoints = $derived(filterProjectionPoints(projection?.items ?? [], query, sector))
	const selectedPoint = $derived(selected ? pointsById.get(selected.id) ?? null : null)
	const selectedNeighbors = $derived((selectedPoint?.neighbors ?? [])
		.map((neighbor) => ({ ...neighbor, point: pointsById.get(neighbor.id) }))
		.filter(hasPoint))

	$effect(() => {
		void refresh()
	})

	async function refresh() {
		await Promise.all([loadStats(), loadMemories(), loadProjection()])
	}

	async function loadStats() {
		statsLoading = true
		try {
			const res = await fetch("/api/openmemory/stats")
			if (!res.ok) throw new Error(await res.text())
			stats = await res.json()
		} catch (err: any) {
			error = err.message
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
			const res = await fetch(`/api/openmemory/memories?${params}`)
			if (!res.ok) throw new Error(await res.text())
			const data = await res.json()
			memories = data.items ?? []
			total = data.total ?? memories.length
			source = data.source ?? "sqlite"
			offset = nextOffset
			if (selected && !memories.some((memory) => memory.id === selected?.id)) selected = memories[0] ?? null
			if (!selected && memories[0]) selected = memories[0]
		} catch (err: any) {
			error = err.message
		} finally {
			loading = false
		}
	}

	async function loadProjection() {
		projectionLoading = true
		try {
			const res = await fetch("/api/openmemory/projection")
			if (!res.ok) throw new Error(await res.text())
			projection = await res.json()
		} catch (err: any) {
			error = err.message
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
			const res = await fetch(`/api/openmemory/memories/${encodeURIComponent(memory.id)}`)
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
			const res = await fetch(`/api/openmemory/memories/${encodeURIComponent(selectedId)}/reinforce`, {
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
		} catch (err: any) {
			actionError = err.message
		} finally {
			actionBusy = ""
		}
	}

	async function deleteSelected() {
		if (!selected) return
		if (!confirm("Delete this OpenMemory record?")) return
		const id = selected.id
		actionBusy = "delete"
		actionError = ""
		try {
			const res = await fetch(`/api/openmemory/memories/${encodeURIComponent(id)}`, { method: "DELETE" })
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
		} catch (err: any) {
			actionError = err.message
		} finally {
			actionBusy = ""
		}
	}

	function formatTime(value: number | null): string {
		if (!value) return "unknown"
		return new Date(value).toLocaleString()
	}

	function shortId(id: string): string {
		return id.slice(0, 8)
	}

	function percent(value: number | null): string {
		if (value === null || value === undefined) return "?"
		return `${Math.round(value * 100)}%`
	}

	function score(value: number): string {
		return `${Math.round(value * 100)}%`
	}

	function pointColor(point: ProjectionPoint | { primary_sector?: string }): string {
		return sectorColors[point.primary_sector || "unknown"] ?? sectorColors.unknown
	}

	function pointSize(point: ProjectionPoint): number {
		return 7 + Math.max(0, Math.min(1, point.salience ?? 0.4)) * 12
	}

	function pointX(point: ProjectionPoint): number {
		return mapCoordinate(point.x, mapPanX)
	}

	function pointY(point: ProjectionPoint): number {
		return mapCoordinate(-point.y, mapPanY)
	}

	function mapCoordinate(value: number, pan: number): number {
		return 50 + pan + value * 43 * mapZoom
	}

	function setMapZoom(nextZoom: number) {
		mapZoom = Math.max(minMapZoom, Math.min(maxMapZoom, Number(nextZoom.toFixed(2))))
		clampMapPan()
	}

	function zoomIn() {
		setMapZoom(mapZoom * mapZoomStep)
	}

	function zoomOut() {
		setMapZoom(mapZoom / mapZoomStep)
	}

	function resetZoom() {
		mapZoom = 1
		mapPanX = 0
		mapPanY = 0
	}

	function handleMapWheel(event: WheelEvent) {
		event.preventDefault()
		const target = event.currentTarget
		if (!(target instanceof HTMLElement)) return
		const rect = target.getBoundingClientRect()
		const anchorX = ((event.clientX - rect.left) / rect.width) * 100
		const anchorY = ((event.clientY - rect.top) / rect.height) * 100
		const scale = event.deltaY < 0 ? mapZoomStep : 1 / mapZoomStep
		zoomAt(scale, anchorX, anchorY)
	}

	function zoomAt(scale: number, anchorX = 50, anchorY = 50) {
		const previousZoom = mapZoom
		const nextZoom = Math.max(minMapZoom, Math.min(maxMapZoom, Number((mapZoom * scale).toFixed(2))))
		if (nextZoom === previousZoom) return
		const appliedScale = nextZoom / previousZoom
		mapPanX = anchorX - 50 + (mapPanX + 50 - anchorX) * appliedScale
		mapPanY = anchorY - 50 + (mapPanY + 50 - anchorY) * appliedScale
		mapZoom = nextZoom
		clampMapPan()
	}

	function clampMapPan() {
		if (mapZoom <= 1) {
			mapPanX = 0
			mapPanY = 0
			return
		}
		const limit = (mapZoom - 1) * 43
		mapPanX = Math.max(-limit, Math.min(limit, mapPanX))
		mapPanY = Math.max(-limit, Math.min(limit, mapPanY))
	}

	function handleMapPointerDown(event: PointerEvent) {
		if (event.button !== 0) return
		const target = event.currentTarget
		if (!(target instanceof HTMLElement)) return
		target.setPointerCapture(event.pointerId)
		mapDrag = {
			pointerId: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			startPanX: mapPanX,
			startPanY: mapPanY,
			moved: false,
		}
	}

	function handleMapPointerMove(event: PointerEvent) {
		if (!mapDrag || mapDrag.pointerId !== event.pointerId) return
		const target = event.currentTarget
		if (!(target instanceof HTMLElement)) return
		const rect = target.getBoundingClientRect()
		const deltaX = ((event.clientX - mapDrag.startX) / rect.width) * 100
		const deltaY = ((event.clientY - mapDrag.startY) / rect.height) * 100
		if (Math.abs(deltaX) > 0.35 || Math.abs(deltaY) > 0.35) mapDrag.moved = true
		mapPanX = mapDrag.startPanX + deltaX
		mapPanY = mapDrag.startPanY + deltaY
		clampMapPan()
	}

	function handleMapPointerUp(event: PointerEvent) {
		if (!mapDrag || mapDrag.pointerId !== event.pointerId) return
		const moved = mapDrag.moved
		const target = event.currentTarget
		if (target instanceof HTMLElement && target.hasPointerCapture(event.pointerId)) {
			target.releasePointerCapture(event.pointerId)
		}
		mapDrag = null
		if (moved) {
			suppressMapPointClick = true
			setTimeout(() => {
				suppressMapPointClick = false
			}, 0)
		}
	}

	function handleMapKeydown(event: KeyboardEvent) {
		const step = event.shiftKey ? 10 : 4
		if (event.key === "+" || event.key === "=") {
			event.preventDefault()
			zoomIn()
			return
		}
		if (event.key === "-" || event.key === "_") {
			event.preventDefault()
			zoomOut()
			return
		}
		if (event.key === "0") {
			event.preventDefault()
			resetZoom()
			return
		}
		if (event.key === "ArrowLeft") {
			event.preventDefault()
			mapPanX += step
		} else if (event.key === "ArrowRight") {
			event.preventDefault()
			mapPanX -= step
		} else if (event.key === "ArrowUp") {
			event.preventDefault()
			mapPanY += step
		} else if (event.key === "ArrowDown") {
			event.preventDefault()
			mapPanY -= step
		} else {
			return
		}
		clampMapPan()
	}

	function handleMapPointClick(point: ProjectionPoint) {
		if (suppressMapPointClick) return
		void selectMemory(projectionRecord(point))
	}

	function filterProjectionPoints(items: ProjectionPoint[], search: string, selectedSector: string): ProjectionPoint[] {
		const needle = search.trim().toLowerCase()
		return items.filter((point) => {
			if (selectedSector && point.primary_sector !== selectedSector) return false
			if (!needle) return true
			const tags = jsonPreview(point.tags).toLowerCase()
			return point.content.toLowerCase().includes(needle) || tags.includes(needle)
		})
	}

	function projectionRecord(point: ProjectionPoint): MemoryRecord {
		return {
			id: point.id,
			content: point.content,
			primary_sector: point.primary_sector,
			tags: point.tags,
			metadata: null,
			created_at: point.created_at,
			updated_at: point.updated_at,
			last_seen_at: point.last_seen_at,
			salience: point.salience,
			decay_lambda: null,
			version: null,
		}
	}

	function hasPoint(neighbor: ProjectionNeighbor & { point?: ProjectionPoint }): neighbor is SelectedNeighbor {
		return Boolean(neighbor.point)
	}

	function jsonPreview(value: unknown): string {
		if (value === null || value === undefined || value === "") return "none"
		if (typeof value === "string") return value
		return JSON.stringify(value, null, 2)
	}
</script>

<section class="memory-panel">
	<div class="memory-head">
		<div>
			<span>openmemory</span>
			<small>{stats?.dbPath ?? "loading memory store"}</small>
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
			<small>{stats?.decayStats.minSalience ?? "?"} min · {stats?.decayStats.maxSalience ?? "?"} max</small>
		</div>
		<div>
			<span class="label">Backend</span>
			<strong>{stats?.source ?? source}</strong>
			<small>{stats?.baseUrl ?? "http://127.0.0.1:8082"}</small>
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

	<div class="memory-map">
		<div class="map-head">
			<div>
				<span>memory space</span>
				<small>{mapPoints.length}/{projection?.items.length ?? 0} plotted · {projection?.method ?? "pca"} · {projection?.dimensions ?? 0}d</small>
			</div>
			<div class="map-head-tools">
				<div class="map-legend">
					{#each sectors.slice(1) as name}
						<span><i style={`background: ${sectorColors[name]}`}></i>{name}</span>
					{/each}
				</div>
				<div class="map-zoom">
					<button type="button" onclick={zoomOut} disabled={mapZoom <= minMapZoom}>−</button>
					<span>{Math.round(mapZoom * 100)}%</span>
					<button type="button" onclick={zoomIn} disabled={mapZoom >= maxMapZoom}>+</button>
					<button type="button" onclick={resetZoom} disabled={mapZoom === 1 && mapPanX === 0 && mapPanY === 0}>reset</button>
				</div>
			</div>
		</div>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<div
			class="map-canvas"
			class:dragging={mapDrag !== null}
			role="application"
			tabindex="0"
			aria-label="OpenMemory embedding projection"
			onwheel={handleMapWheel}
			onkeydown={handleMapKeydown}
			onpointerdown={handleMapPointerDown}
			onpointermove={handleMapPointerMove}
			onpointerup={handleMapPointerUp}
			onpointercancel={handleMapPointerUp}
		>
			<svg class="map-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
				<line x1="50" y1="5" x2="50" y2="95"></line>
				<line x1="5" y1="50" x2="95" y2="50"></line>
				{#if selectedPoint}
					{#each selectedNeighbors as neighbor}
						{#if neighbor.point}
							<line
								class="neighbor-line"
								x1={pointX(selectedPoint)}
								y1={pointY(selectedPoint)}
								x2={pointX(neighbor.point)}
								y2={pointY(neighbor.point)}
							></line>
						{/if}
					{/each}
				{/if}
			</svg>
			{#each mapPoints as point (point.id)}
				<button
					type="button"
					class="map-point"
					class:selected={selected?.id === point.id}
					class:hovered={hoveredPoint === point.id}
					style={`left: ${pointX(point)}%; top: ${pointY(point)}%; width: ${pointSize(point)}px; height: ${pointSize(point)}px; background: ${pointColor(point)};`}
					title={`${point.primary_sector} · ${percent(point.salience)} · ${point.content}`}
					onclick={() => handleMapPointClick(point)}
					onmouseenter={() => hoveredPoint = point.id}
					onmouseleave={() => hoveredPoint = null}
				>
					<span>{shortId(point.id)}</span>
				</button>
			{/each}
			{#if projectionLoading}
				<div class="map-empty">projecting memories…</div>
			{:else if mapPoints.length === 0}
				<div class="map-empty">no memories to plot</div>
			{/if}
		</div>
	</div>

	<form class="memory-toolbar" onsubmit={(event) => { event.preventDefault(); submitSearch() }}>
		<input bind:value={query} placeholder="Search memories" />
		<select bind:value={sector} onchange={submitSearch}>
			{#each sectors as option}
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

		<aside class="memory-detail">
			{#if selected}
				<div class="detail-top">
					<div>
						<span class="detail-id">{selected.id}</span>
						<strong>{selected.primary_sector || "unknown sector"}</strong>
					</div>
					<div class="detail-actions">
						<button onclick={reinforceSelected} disabled={actionBusy !== ""}>{actionBusy === "reinforce" ? "…" : "reinforce"}</button>
						<button class="danger" onclick={deleteSelected} disabled={actionBusy !== ""}>{actionBusy === "delete" ? "…" : "delete"}</button>
					</div>
				</div>
				{#if actionError}<div class="memory-error">{actionError}</div>{/if}
				<pre class="memory-full">{selected.content}</pre>
				<div class="detail-grid">
					<div><span>created</span><strong>{formatTime(selected.created_at)}</strong></div>
					<div><span>updated</span><strong>{formatTime(selected.updated_at)}</strong></div>
					<div><span>last seen</span><strong>{formatTime(selected.last_seen_at)}</strong></div>
					<div><span>salience</span><strong>{selected.salience?.toFixed(4) ?? "unknown"}</strong></div>
					<div><span>decay</span><strong>{selected.decay_lambda?.toFixed(4) ?? "unknown"}</strong></div>
					<div><span>version</span><strong>{selected.version ?? "unknown"}</strong></div>
				</div>
				<div class="json-block">
					<span>tags</span>
					<pre>{jsonPreview(selected.tags)}</pre>
				</div>
				<div class="json-block">
					<span>metadata</span>
					<pre>{jsonPreview(selected.metadata)}</pre>
				</div>
				{#if selectedNeighbors.length}
					<div class="json-block">
						<span>nearest memories</span>
						<div class="neighbor-list">
							{#each selectedNeighbors as neighbor}
								<button type="button" onclick={() => selectMemory(projectionRecord(neighbor.point))}>
									<i style={`background: ${pointColor(neighbor.point)}`}></i>
									<span>{score(neighbor.score)}</span>
									<strong>{neighbor.point.content}</strong>
								</button>
							{/each}
						</div>
					</div>
				{/if}
			{:else}
				<div class="memory-empty">select a memory</div>
			{/if}
		</aside>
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
	.pager button,
	.detail-actions button {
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
	.stats-grid > div,
	.detail-grid > div,
	.json-block {
		min-width: 0;
		border: 1px solid #203020;
		padding: 0.55rem;
	}
	.label,
	.detail-grid span,
	.json-block span,
	small {
		display: block;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.label,
	.detail-grid span,
	.json-block span {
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
	.memory-map {
		margin: 0 0.75rem 0.75rem;
		border: 1px solid #203020;
		background: #0d120d;
	}
	.map-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.5rem 0.6rem;
		border-bottom: 1px solid #1d291d;
		color: var(--muted);
		text-transform: uppercase;
	}
	.map-head-tools {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 0.85rem;
		min-width: 0;
	}
	.map-legend {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 0.35rem 0.7rem;
		font-size: 0.72rem;
		text-transform: none;
	}
	.map-zoom {
		display: inline-flex;
		align-items: center;
		flex: 0 0 auto;
		gap: 0.3rem;
		text-transform: none;
	}
	.map-zoom button {
		min-width: 2rem;
		height: 1.7rem;
		padding: 0 0.35rem;
	}
	.map-zoom span {
		min-width: 3.4rem;
		color: var(--text);
		text-align: center;
	}
	.map-legend span,
	.neighbor-list button {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
	}
	.map-legend i,
	.neighbor-list i {
		width: 0.65rem;
		height: 0.65rem;
		border-radius: 50%;
		box-shadow: 0 0 0 1px #0a0f0a;
	}
	.map-canvas {
		position: relative;
		height: clamp(220px, 32vh, 380px);
		overflow: hidden;
		overscroll-behavior: contain;
		cursor: grab;
		touch-action: none;
		user-select: none;
		background:
			linear-gradient(#152015 1px, transparent 1px),
			linear-gradient(90deg, #152015 1px, transparent 1px);
		background-size: 10% 10%;
	}
	.map-canvas.dragging {
		cursor: grabbing;
	}
	.map-lines {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		pointer-events: none;
	}
	.map-lines line {
		stroke: #263626;
		stroke-width: 0.2;
	}
	.map-lines .neighbor-line {
		stroke: #c9e8c9;
		stroke-opacity: 0.38;
		stroke-width: 0.35;
	}
	.map-point {
		position: absolute;
		z-index: 1;
		display: grid;
		place-items: center;
		min-width: 7px;
		min-height: 7px;
		padding: 0;
		border: 1px solid #061006;
		border-radius: 50%;
		color: #ffffff;
		box-shadow: 0 0 0 1px rgb(255 255 255 / 0.08), 0 0 10px rgb(255 255 255 / 0.08);
		transform: translate(-50%, -50%);
	}
	.map-point:hover,
	.map-point.hovered,
	.map-point.selected {
		z-index: 3;
		box-shadow: 0 0 0 2px #f6fff6, 0 0 16px rgb(246 255 246 / 0.45);
	}
	.map-point span {
		position: absolute;
		bottom: calc(100% + 0.25rem);
		left: 50%;
		display: none;
		padding: 0.16rem 0.28rem;
		border: 1px solid #324332;
		border-radius: 4px;
		background: #101510;
		color: var(--text);
		font-size: 0.65rem;
		white-space: nowrap;
		transform: translateX(-50%);
	}
	.map-point:hover span,
	.map-point.selected span {
		display: block;
	}
	.map-empty {
		position: absolute;
		inset: 0;
		display: grid;
		place-items: center;
		color: var(--muted);
		background: rgb(13 18 13 / 0.72);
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
	.memory-list,
	.memory-detail {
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
	.memory-detail {
		padding: 0.75rem;
	}
	.detail-top {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 0.75rem;
	}
	.detail-id {
		display: block;
		max-width: 100%;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.detail-actions {
		display: flex;
		gap: 0.45rem;
		flex-shrink: 0;
	}
	.detail-actions .danger {
		border-color: #5a2a2a;
		color: #ff9a9a;
	}
	.memory-full {
		margin: 0 0 0.75rem;
		padding: 0.75rem;
		border: 1px solid #203020;
		background: #0d120d;
		color: var(--text);
		white-space: pre-wrap;
		word-break: break-word;
	}
	.detail-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 0.55rem;
		margin-bottom: 0.75rem;
	}
	.json-block {
		margin-bottom: 0.55rem;
	}
	.json-block pre {
		margin: 0;
		max-height: 180px;
		overflow: auto;
		color: #d7e6d7;
		white-space: pre-wrap;
		word-break: break-word;
	}
	.neighbor-list {
		display: grid;
		gap: 0.35rem;
	}
	.neighbor-list button {
		width: 100%;
		min-width: 0;
		padding: 0.4rem;
		text-align: left;
	}
	.neighbor-list span {
		flex: 0 0 auto;
		color: var(--muted);
	}
	.neighbor-list strong {
		color: var(--text);
	}
	@media (max-width: 900px) {
		.stats-grid,
		.memory-grid,
		.detail-grid {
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
		.map-head {
			align-items: flex-start;
			flex-direction: column;
		}
		.map-head-tools {
			align-items: flex-start;
			flex-direction: column;
		}
		.map-legend {
			justify-content: flex-start;
		}
	}
	@media (max-width: 520px) {
		.stats-grid,
		.memory-toolbar {
			grid-template-columns: 1fr;
		}
		.detail-top,
		.detail-actions {
			flex-direction: column;
		}
	}
</style>

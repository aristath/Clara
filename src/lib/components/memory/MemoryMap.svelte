<script lang="ts">
	import {
		clampMemoryMapPan,
		filterProjectionPoints,
		mapCoordinate,
		memoryPercent as percent,
		memoryPointColor as pointColor,
		memoryPointSize as pointSize,
		memorySectors as sectors,
		projectionPointMap,
		projectionRecord,
		selectedProjectionNeighbors,
		shortMemoryId as shortId,
		type MemoryRecord,
		type MemoryStats,
		type ProjectionData,
		type ProjectionPoint,
	} from "$lib/memory-view"

	const minMapZoom = 1
	const maxMapZoom = 8
	const mapZoomStep = 1.25

	let {
		projection,
		query,
		sector,
		selected,
		stats,
		projectionLoading,
		onSelect,
	} = $props<{
		projection: ProjectionData | null
		query: string
		sector: string
		selected: MemoryRecord | null
		stats: MemoryStats | null
		projectionLoading: boolean
		onSelect: (memory: MemoryRecord) => void | Promise<void>
	}>()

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

	const pointsById = $derived(projectionPointMap(projection))
	const mapPoints = $derived(filterProjectionPoints(projection?.items ?? [], query, sector))
	const selectedPoint = $derived(selected ? pointsById.get(selected.id) ?? null : null)
	const selectedNeighbors = $derived(selectedProjectionNeighbors(selectedPoint, pointsById))
	const sectorOptions = $derived([
		"",
		...new Set([
			...Object.keys(stats?.sectorCounts ?? {}),
			...sectors.slice(1),
		]),
	])

	function pointX(point: ProjectionPoint): number {
		return mapCoordinate(point.x, mapPanX, mapZoom)
	}

	function pointY(point: ProjectionPoint): number {
		return mapCoordinate(-point.y, mapPanY, mapZoom)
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
		const clamped = clampMemoryMapPan(mapZoom, mapPanX, mapPanY)
		mapPanX = clamped.x
		mapPanY = clamped.y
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
		void onSelect(projectionRecord(point))
	}
</script>

<div class="memory-map">
	<div class="map-head">
		<div>
			<span>memory space</span>
			<small>{mapPoints.length}/{projection?.items.length ?? 0} plotted · {projection?.method ?? "pca"} · {projection?.dimensions ?? 0}d</small>
		</div>
		<div class="map-head-tools">
			<div class="map-legend">
				{#each sectorOptions.slice(1) as name}
					<span><i style={`background: ${pointColor({ primary_sector: name })}`}></i>{name}</span>
				{/each}
			</div>
			<div class="map-zoom">
				<button type="button" onclick={zoomOut} disabled={mapZoom <= minMapZoom}>-</button>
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
		aria-label="memory embedding projection"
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
			<div class="map-empty">projecting memories...</div>
		{:else if mapPoints.length === 0}
			<div class="map-empty">no memories to plot</div>
		{/if}
	</div>
</div>

<style>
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
	button {
		background: transparent;
		border: 1px solid #2c3a2c;
		border-radius: 6px;
		color: var(--text);
		cursor: pointer;
		font: inherit;
	}
	button:hover:not(:disabled) {
		background: #1c241c;
	}
	button:disabled {
		cursor: default;
		opacity: 0.45;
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
	.map-legend span {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
	}
	.map-legend i {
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
	small {
		display: block;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	@media (max-width: 900px) {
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
</style>

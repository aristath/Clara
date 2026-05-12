import { formatLocalDateTime } from "$lib/local-datetime"

export interface MemoryRecord {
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

export interface MemoryStats {
	totalMemories: number
	recentMemories: number
	sectorCounts?: Record<string, number>
	avgSalience?: string
	decayStats?: {
		total: number
		avgLambda: string
		minSalience: string
		maxSalience: string
	}
	source: string
	baseUrl?: string
	dbPath?: string
	system?: { uptime?: { seconds: number; days: number; hours: number }; heapUsed?: number }
	config?: Record<string, unknown>
}

export interface ProjectionNeighbor {
	id: string
	score: number
}

export interface ProjectionPoint {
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

export interface ProjectionData {
	items: ProjectionPoint[]
	source: string
	method: string
	dimensions: number
	generatedAt: number
}

export interface SelectedNeighbor extends ProjectionNeighbor {
	point: ProjectionPoint
}

export const memorySectors = ["", "semantic", "procedural", "reflective", "episodic", "emotional"]

export const memorySectorColors: Record<string, string> = {
	semantic: "#6cc6ff",
	procedural: "#f2c14e",
	reflective: "#b892ff",
	episodic: "#64d990",
	emotional: "#ff7aa8",
	unknown: "#9aa89a",
}

const memorySectorPalette = [
	"#6cc6ff",
	"#f2c14e",
	"#b892ff",
	"#64d990",
	"#ff7aa8",
	"#78d381",
	"#ff9f6e",
	"#d8d88a",
]

function stableColorIndex(value: string): number {
	let hash = 0
	for (const char of value) hash = ((hash << 5) - hash + char.codePointAt(0)!) | 0
	return Math.abs(hash) % memorySectorPalette.length
}

export function formatMemoryTime(value: number | null): string {
	if (!value) return "unknown"
	return formatLocalDateTime(value)
}

export function shortMemoryId(id: string): string {
	return id.slice(0, 8)
}

export function memoryPercent(value: number | null): string {
	if (value === null || value === undefined) return "?"
	return `${Math.round(value * 100)}%`
}

export function memoryScore(value: number): string {
	return `${Math.round(value * 100)}%`
}

export function memoryPointColor(point: ProjectionPoint | { primary_sector?: string }): string {
	const sector = point.primary_sector || "unknown"
	return memorySectorColors[sector] ?? memorySectorPalette[stableColorIndex(sector)]
}

export function memoryPointSize(point: ProjectionPoint): number {
	return 7 + Math.max(0, Math.min(1, point.salience ?? 0.4)) * 12
}

export function mapCoordinate(value: number, pan: number, zoom: number): number {
	return 50 + pan + value * 43 * zoom
}

export function clampMemoryMapPan(zoom: number, panX: number, panY: number): { x: number; y: number } {
	if (zoom <= 1) return { x: 0, y: 0 }
	const limit = (zoom - 1) * 43
	return {
		x: Math.max(-limit, Math.min(limit, panX)),
		y: Math.max(-limit, Math.min(limit, panY)),
	}
}

export function filterProjectionPoints(items: ProjectionPoint[], search: string, selectedSector: string): ProjectionPoint[] {
	const needle = search.trim().toLowerCase()
	return items.filter((point) => {
		if (selectedSector && point.primary_sector !== selectedSector) return false
		if (!needle) return true
		const tags = jsonPreview(point.tags).toLowerCase()
		return point.content.toLowerCase().includes(needle) || tags.includes(needle)
	})
}

export function projectionRecord(point: ProjectionPoint): MemoryRecord {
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

export function projectionPointMap(data: ProjectionData | null | undefined): Map<string, ProjectionPoint> {
	return new Map((data?.items ?? []).map((point) => [point.id, point]))
}

export function hasProjectionPoint(neighbor: ProjectionNeighbor & { point?: ProjectionPoint }): neighbor is SelectedNeighbor {
	return Boolean(neighbor.point)
}

export function selectedProjectionNeighbors(
	point: ProjectionPoint | null | undefined,
	pointsById: Map<string, ProjectionPoint>,
): SelectedNeighbor[] {
	return (point?.neighbors ?? [])
		.map((neighbor) => ({ ...neighbor, point: pointsById.get(neighbor.id) }))
		.filter(hasProjectionPoint)
}

export function jsonPreview(value: unknown): string {
	if (value === null || value === undefined || value === "") return "none"
	if (typeof value === "string") return value
	return JSON.stringify(value, null, 2)
}

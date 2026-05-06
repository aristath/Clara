import type { MemoryProjection } from "./memory-store"

const PROJECTION_ITERATIONS = 36
const PROJECTION_NEIGHBORS = 5

export interface MemoryProjectionRecord {
	id: string
	content: string
	primary_sector: string
	tags: unknown
	created_at: number | null
	updated_at: number | null
	last_seen_at: number | null
	salience: number | null
	vector: Float32Array
}

export function buildMemoryProjection(
	records: MemoryProjectionRecord[],
	options: { source: string; cacheKey: string; method?: string },
): MemoryProjection {
	const first = records.find((record) => record.vector.length > 0)
	const dimensions = first?.vector.length ?? 0
	const validRecords = dimensions
		? records.filter((record) => record.vector.length === dimensions && isFiniteVector(record.vector))
		: []

	if (!validRecords.length) {
		return {
			items: [],
			source: options.source,
			method: options.method ?? "pca",
			dimensions: 0,
			generatedAt: Date.now(),
			cacheKey: options.cacheKey,
		}
	}

	const vectors = validRecords.map((record) => record.vector)
	const centered = centerVectors(vectors, dimensions)
	const pc1 = powerComponent(centered, dimensions, 1)
	const pc2 = powerComponent(centered, dimensions, 2, pc1)
	const raw = centered.map((vector) => [dot(vector, pc1), dot(vector, pc2)] as const)
	const coords = normalizeCoordinates(raw)
	const neighbors = nearestNeighbors(vectors)

	return {
		items: validRecords.map((record, index) => ({
			id: record.id,
			content: record.content,
			primary_sector: record.primary_sector,
			tags: record.tags,
			created_at: record.created_at,
			updated_at: record.updated_at,
			last_seen_at: record.last_seen_at,
			salience: record.salience,
			x: coords[index][0],
			y: coords[index][1],
			neighbors: neighbors[index].map((neighbor) => ({
				id: validRecords[neighbor.index].id,
				score: Number(neighbor.score.toFixed(4)),
			})),
		})),
		source: options.source,
		method: options.method ?? "pca",
		dimensions,
		generatedAt: Date.now(),
		cacheKey: options.cacheKey,
	}
}

export function bufferToFloat32Vector(buffer: Buffer, dimensions: number): Float32Array {
	const bytes = buffer.byteLength >= dimensions * 4 ? buffer.subarray(0, dimensions * 4) : buffer
	return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4))
}

function isFiniteVector(vector: Float32Array): boolean {
	for (const value of vector) {
		if (!Number.isFinite(value)) return false
	}
	return true
}

function centerVectors(vectors: Float32Array[], dimensions: number): Float32Array[] {
	const mean = new Float64Array(dimensions)
	for (const vector of vectors) {
		for (let i = 0; i < dimensions; i++) mean[i] += vector[i] ?? 0
	}
	for (let i = 0; i < dimensions; i++) mean[i] /= vectors.length
	return vectors.map((vector) => {
		const centered = new Float32Array(dimensions)
		for (let i = 0; i < dimensions; i++) centered[i] = (vector[i] ?? 0) - mean[i]
		return centered
	})
}

function powerComponent(
	centered: Float32Array[],
	dimensions: number,
	seed: number,
	orthogonalTo?: Float32Array,
): Float32Array {
	let v = seededUnitVector(dimensions, seed)
	for (let iteration = 0; iteration < PROJECTION_ITERATIONS; iteration++) {
		let next = multiplyCovariance(centered, v, dimensions)
		if (orthogonalTo) next = subtractProjection(next, orthogonalTo)
		v = normalize(next)
	}
	return orientVector(v)
}

function multiplyCovariance(centered: Float32Array[], vector: Float32Array, dimensions: number): Float32Array {
	const out = new Float32Array(dimensions)
	for (const row of centered) {
		const projection = dot(row, vector)
		for (let i = 0; i < dimensions; i++) out[i] += row[i] * projection
	}
	return out
}

function seededUnitVector(dimensions: number, seed: number): Float32Array {
	const vector = new Float32Array(dimensions)
	for (let i = 0; i < dimensions; i++) vector[i] = Math.sin((i + 1) * (seed * 12.9898 + 78.233))
	return normalize(vector)
}

function subtractProjection(vector: Float32Array, onto: Float32Array): Float32Array {
	const scale = dot(vector, onto)
	const out = new Float32Array(vector.length)
	for (let i = 0; i < vector.length; i++) out[i] = vector[i] - scale * onto[i]
	return out
}

function normalize(vector: Float32Array): Float32Array {
	let norm = 0
	for (const value of vector) norm += value * value
	if (norm <= 1e-12) return vector
	const out = new Float32Array(vector.length)
	const scale = 1 / Math.sqrt(norm)
	for (let i = 0; i < vector.length; i++) out[i] = vector[i] * scale
	return out
}

function orientVector(vector: Float32Array): Float32Array {
	let maxIndex = 0
	for (let i = 1; i < vector.length; i++) {
		if (Math.abs(vector[i]) > Math.abs(vector[maxIndex])) maxIndex = i
	}
	if (vector[maxIndex] >= 0) return vector
	const out = new Float32Array(vector.length)
	for (let i = 0; i < vector.length; i++) out[i] = -vector[i]
	return out
}

function normalizeCoordinates(coords: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
	if (coords.length === 1) return [[0, 0]]
	const xs = coords.map(([x]) => x)
	const ys = coords.map(([, y]) => y)
	const minX = Math.min(...xs)
	const maxX = Math.max(...xs)
	const minY = Math.min(...ys)
	const maxY = Math.max(...ys)
	const spanX = maxX - minX || 1
	const spanY = maxY - minY || 1
	return coords.map(([x, y]) => [
		((x - minX) / spanX) * 2 - 1,
		((y - minY) / spanY) * 2 - 1,
	])
}

function nearestNeighbors(vectors: Float32Array[]): Array<Array<{ index: number; score: number }>> {
	return vectors.map((vector, index) => {
		const scores: Array<{ index: number; score: number }> = []
		for (let candidate = 0; candidate < vectors.length; candidate++) {
			if (candidate === index) continue
			scores.push({ index: candidate, score: cosine(vector, vectors[candidate]) })
		}
		return scores.sort((a, b) => b.score - a.score).slice(0, PROJECTION_NEIGHBORS)
	})
}

function cosine(a: Float32Array, b: Float32Array): number {
	let product = 0
	let normA = 0
	let normB = 0
	const length = Math.min(a.length, b.length)
	for (let i = 0; i < length; i++) {
		product += a[i] * b[i]
		normA += a[i] * a[i]
		normB += b[i] * b[i]
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB)
	return denom ? product / denom : 0
}

function dot(a: Float32Array, b: Float32Array): number {
	let result = 0
	const length = Math.min(a.length, b.length)
	for (let i = 0; i < length; i++) result += a[i] * b[i]
	return result
}

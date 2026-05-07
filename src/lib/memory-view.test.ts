import { describe, expect, it } from 'vitest'

import {
	clampMemoryMapPan,
	filterProjectionPoints,
	jsonPreview,
	mapCoordinate,
	memoryPercent,
	memoryPointColor,
	projectionPointMap,
	projectionRecord,
	selectedProjectionNeighbors,
	type ProjectionPoint,
} from './memory-view'

const point = (overrides: Partial<ProjectionPoint>): ProjectionPoint => ({
	id: 'memory-1',
	content: 'Example Company backlog supports long-term revenue visibility.',
	primary_sector: 'semantic',
	tags: ['example-company', 'backlog'],
	created_at: 1000,
	updated_at: 2000,
	last_seen_at: null,
	salience: 0.8,
	x: 0.25,
	y: -0.5,
	neighbors: [],
	...overrides,
})

describe('memory view helpers', () => {
	it('filters projection points by sector, content, and tags', () => {
		const points = [
			point({ id: 'a' }),
			point({ id: 'b', primary_sector: 'procedural', content: 'Checklist for reviews.', tags: ['process'] }),
		]

		expect(filterProjectionPoints(points, 'backlog', '')).toEqual([points[0]])
		expect(filterProjectionPoints(points, 'process', '')).toEqual([points[1]])
		expect(filterProjectionPoints(points, '', 'semantic')).toEqual([points[0]])
	})

	it('converts projection points to memory records without inventing metadata', () => {
		expect(projectionRecord(point({ id: 'abc123456789' }))).toMatchObject({
			id: 'abc123456789',
			content: 'Example Company backlog supports long-term revenue visibility.',
			metadata: null,
			decay_lambda: null,
			version: null,
		})
	})

	it('keeps map coordinates and pan bounded', () => {
		expect(mapCoordinate(0.5, 2, 2)).toBe(95)
		expect(clampMemoryMapPan(1, 100, -100)).toEqual({ x: 0, y: 0 })
		expect(clampMemoryMapPan(2, 100, -100)).toEqual({ x: 43, y: -43 })
	})

	it('formats small display values predictably', () => {
		expect(memoryPercent(null)).toBe('?')
		expect(memoryPercent(0.876)).toBe('88%')
		expect(jsonPreview('')).toBe('none')
	})

	it('assigns stable colors to arbitrary memory sectors', () => {
		expect(memoryPointColor({ primary_sector: 'macro' })).toBe(memoryPointColor({ primary_sector: 'macro' }))
		expect(memoryPointColor({ primary_sector: 'macro' })).toMatch(/^#[0-9a-f]{6}$/i)
	})

	it('builds projection maps and typed neighbor lists', () => {
		const points = [
			point({ id: 'a', neighbors: [{ id: 'b', score: 0.91 }, { id: 'missing', score: 0.1 }] }),
			point({ id: 'b', content: 'Second memory.' }),
		]
		const byId = projectionPointMap({ items: points, source: 'test', method: 'pca', dimensions: 2, generatedAt: 1 })

		expect(byId.get('a')).toBe(points[0])
		expect(selectedProjectionNeighbors(points[0], byId)).toEqual([
			{ id: 'b', score: 0.91, point: points[1] },
		])
	})
})

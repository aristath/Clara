import { describe, expect, it } from 'vitest'
import { beginRuntimeWork, isRuntimeIdle, listRuntimeWork } from './runtime-busy'

describe('runtime-busy', () => {
	it('tracks active local LLM work', () => {
		expect(isRuntimeIdle()).toBe(true)

		const finishChat = beginRuntimeWork('chat', 'c1', 1000)
		const finishPipeline = beginRuntimeWork('pipeline', 'p1', 2000)

		expect(isRuntimeIdle()).toBe(false)
		expect(listRuntimeWork()).toEqual([
			{ kind: 'chat', id: 'c1', startedAt: 1000 },
			{ kind: 'pipeline', id: 'p1', startedAt: 2000 },
		])

		finishChat()
		expect(isRuntimeIdle()).toBe(false)
		finishPipeline()
		expect(isRuntimeIdle()).toBe(true)
		finishPipeline()
		expect(isRuntimeIdle()).toBe(true)
	})
})

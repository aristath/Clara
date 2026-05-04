import { describe, expect, it } from 'vitest'
import { beginRuntimeWork, isRuntimeIdle, listRuntimeWork } from './runtime-busy'

describe('runtime-busy', () => {
	it('tracks active local LLM work', () => {
		expect(isRuntimeIdle()).toBe(true)

		const finishChat = beginRuntimeWork('chat', 'c1', 1000)
		const finishWorkflow = beginRuntimeWork('workflow', 'w1', 2000)

		expect(isRuntimeIdle()).toBe(false)
		expect(listRuntimeWork()).toEqual([
			{ kind: 'chat', id: 'c1', startedAt: 1000 },
			{ kind: 'workflow', id: 'w1', startedAt: 2000 },
		])

		finishChat()
		expect(isRuntimeIdle()).toBe(false)
		finishWorkflow()
		expect(isRuntimeIdle()).toBe(true)
		finishWorkflow()
		expect(isRuntimeIdle()).toBe(true)
	})
})

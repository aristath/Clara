import { describe, expect, it, vi } from 'vitest'
import { currentUserId } from '../core/users'
import { createWorkingMemory } from '../memory/working-memory'
import { memoryTools } from './memory'

vi.mock('../core/users', () => ({
	currentUserId: vi.fn(() => 'user-2'),
}))

vi.mock('../memory/working-memory', () => ({
	createWorkingMemory: vi.fn(async () => ({
		memory: { memoryId: 'mem-1', status: 'active' },
	})),
}))

function tool() {
	const found = memoryTools.find((candidate) => candidate.name === 'remember_working_memory')
	if (!found) throw new Error('remember_working_memory tool not registered')
	return found
}

describe('memory tools', () => {
	it('creates working memory from a local event timestamp', async () => {
		const eventAt = new Date(2030, 0, 15, 15, 0, 0).getTime()
		const result = await tool().execute({
			content: 'Mary has a project planning meeting on 2030-01-15 at 15:00.',
			event_at: '2030-01-15 15:00:00',
		})

		expect(currentUserId).toHaveBeenCalled()
		expect(createWorkingMemory).toHaveBeenCalledWith({
			content: 'Mary has a project planning meeting on 2030-01-15 at 15:00.',
			userId: 'user-2',
			eventAt,
		})
		expect(result).toMatchObject({
			ok: true,
			data: { memory_id: 'mem-1' },
		})
	})

	it('requires event_at so working memories are time-relevant', async () => {
		await expect(tool().execute({
			content: 'A time-relevant fact',
		})).rejects.toThrow('event_at is required')
	})
})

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
		actions: [{ id: 'action-1', status: 'pending' }],
	})),
}))

function tool() {
	const found = memoryTools.find((candidate) => candidate.name === 'remember_working_memory')
	if (!found) throw new Error('remember_working_memory tool not registered')
	return found
}

describe('memory tools', () => {
	it('creates working memory and optional reminder from ISO timestamps', async () => {
		const result = await tool().execute({
			content: 'Mary has an project planning meeting on 2030-01-15 at 15:00 UTC.',
			active_until: '2030-01-16T22:00:00.000Z',
			event_at: '2030-01-15T15:00:00.000Z',
			reminder_at: '2030-01-15T14:30:00.000Z',
			reminder_message: "Don't forget your project planning meeting.",
			silent: true,
		})

		expect(currentUserId).toHaveBeenCalled()
		expect(createWorkingMemory).toHaveBeenCalledWith({
			content: 'Mary has an project planning meeting on 2030-01-15 at 15:00 UTC.',
			userId: 'user-2',
			activeUntil: Date.parse('2030-01-16T22:00:00.000Z'),
			eventAt: Date.parse('2030-01-15T15:00:00.000Z'),
			reminder: {
				dueAt: Date.parse('2030-01-15T14:30:00.000Z'),
				message: "Don't forget your project planning meeting.",
				silent: true,
			},
		})
		expect(result).toMatchObject({
			ok: true,
			data: { memory_id: 'mem-1', action_count: 1 },
		})
	})

	it('requires active_until so working memories have a defined lifecycle', async () => {
		await expect(tool().execute({
			content: 'A temporary fact',
		})).rejects.toThrow('active_until is required')
	})

	it('requires reminder_message when reminder_at is present', async () => {
		await expect(tool().execute({
			content: 'A temporary fact',
			active_until: '2030-01-16T22:00:00.000Z',
			reminder_at: '2030-01-15T14:30:00.000Z',
		})).rejects.toThrow('reminder_message is required when reminder_at is set')
	})
})

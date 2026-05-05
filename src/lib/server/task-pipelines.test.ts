import { describe, expect, it } from 'vitest'
import { createAppDb } from './app-db'
import { deleteTask, savePipeline, saveTask } from './task-pipelines'
import type { PipelineDefinition, TaskDefinition } from '$lib/types/task-pipeline'

function promptTask(id = 'research-query'): TaskDefinition {
	return {
		id,
		name: 'Research query',
		type: 'prompt',
		timeout: 0,
		config: { prompt: 'Research this.' },
	}
}

function pipeline(overrides: Partial<PipelineDefinition> = {}): PipelineDefinition {
	return {
		id: 'securities-research',
		name: 'Securities research',
		enabled: false,
		schedule: null,
		steps: [{ id: 'one', task: 'research-query' }],
		...overrides,
	}
}

describe('task and pipeline definition storage guards', () => {
	it('allows invalid disabled pipeline drafts but rejects enabling them', () => {
		const handle = createAppDb(':memory:')
		const draft = pipeline({ steps: [{ id: 'one', task: 'missing-task' }] })

		expect(() => savePipeline(draft, handle)).not.toThrow()
		expect(() => savePipeline({ ...draft, enabled: true }, handle)).toThrow(/missing task/)
	})

	it('rejects enabled pipelines with dependency cycles', () => {
		const handle = createAppDb(':memory:')
		saveTask(promptTask(), handle)

		expect(() => savePipeline(pipeline({
			enabled: true,
			steps: [
				{ id: 'one', task: 'research-query', dependsOn: ['two'] },
				{ id: 'two', task: 'research-query', dependsOn: ['one'] },
			],
		}), handle)).toThrow(/cycle/)
	})

	it('blocks deleting a task while any pipeline references it', () => {
		const handle = createAppDb(':memory:')
		saveTask(promptTask(), handle)
		savePipeline(pipeline(), handle)

		expect(() => deleteTask('research-query', handle)).toThrow(/used by pipeline/)
		expect(handle.getTaskDefinition('research-query')).not.toBeNull()
	})
})

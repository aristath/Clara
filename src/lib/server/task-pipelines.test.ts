import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAppDb } from './app-db'
import {
	deletePipeline,
	deleteTask,
	getTask,
	lintPipeline,
	listPipelines,
	listTasks,
	savePipeline,
	saveTask,
} from './task-pipelines'
import type { PipelineDefinition, TaskDefinition } from '$lib/types/task-pipeline'

const tempDirs: string[] = []

function coreFixture() {
	const root = mkdtempSync(join(tmpdir(), 'assistant-task-pipelines-'))
	tempDirs.push(root)
	const coreTaskDir = join(root, 'tasks')
	const corePipelineDir = join(root, 'pipelines')
	mkdirSync(coreTaskDir)
	mkdirSync(corePipelineDir)
	return { coreTaskDir, corePipelineDir }
}

function writeJson(file: string, value: unknown) {
	writeFileSync(file, `${JSON.stringify(value, null, '\t')}\n`)
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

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

	it('blocks deleting a task referenced inside pipeline control flow', () => {
		const handle = createAppDb(':memory:')
		saveTask(promptTask(), handle)
		savePipeline(pipeline({
			steps: [
				{
					type: 'condition',
					id: 'has-research',
					question: 'Did research run?',
					yes: [{ id: 'nested', task: 'research-query' }],
					no: [],
				},
			],
		}), handle)

		expect(() => deleteTask('research-query', handle)).toThrow(/used by pipeline/)
	})

	it('loads core task and pipeline JSON alongside user definitions', () => {
		const handle = createAppDb(':memory:')
		const options = coreFixture()
		writeJson(join(options.coreTaskDir, 'core-task.json'), {
			id: 'core-task',
			name: 'Core task',
			type: 'prompt',
			timeout: 0,
			config: { prompt: 'Run core behavior.' },
		})
		writeJson(join(options.corePipelineDir, 'core-pipeline.json'), {
			id: 'core-pipeline',
			name: 'Core pipeline',
			enabled: true,
			schedule: null,
			schedulePolicy: { staleAfterSeconds: 3600 },
			steps: [{ id: 'run', task: 'core-task' }],
		})
		saveTask(promptTask(), handle, options)

		expect(listTasks(handle, options).map((task) => task.id)).toEqual(['core-task', 'research-query'])
		expect(getTask('core-task', handle, options)).toMatchObject({ name: 'Core task' })
		expect(lintPipeline('core-pipeline', handle, options)).toMatchObject({ ok: true })
	})

	it('keeps checked-in core pipeline JSON lint-clean', () => {
		const handle = createAppDb(':memory:')

		expect(getTask('update-wiki-index', handle)).toMatchObject({ type: 'shell' })
		for (const pipeline of listPipelines(handle)) {
			expect(lintPipeline(pipeline.id, handle), pipeline.id).toMatchObject({ ok: true, errors: [] })
		}
	})

	it('keeps core task and pipeline definitions read-only from SQLite APIs', () => {
		const handle = createAppDb(':memory:')
		const options = coreFixture()
		writeJson(join(options.coreTaskDir, 'core-task.json'), {
			id: 'core-task',
			name: 'Core task',
			type: 'prompt',
			timeout: 0,
			config: { prompt: 'Run core behavior.' },
		})
		writeJson(join(options.corePipelineDir, 'core-pipeline.json'), {
			id: 'core-pipeline',
			name: 'Core pipeline',
			enabled: false,
			schedule: null,
			steps: [{ id: 'run', task: 'core-task' }],
		})

		expect(() => saveTask({ ...promptTask('core-task'), name: 'Edited core task' }, handle, options)).toThrow(/core/)
		expect(() => deleteTask('core-task', handle, options)).toThrow(/core/)
		expect(() => savePipeline({ ...pipeline({ id: 'core-pipeline' }), name: 'Edited core pipeline' }, handle, options)).toThrow(/core/)
		expect(() => deletePipeline('core-pipeline', handle, options)).toThrow(/core/)
	})
})

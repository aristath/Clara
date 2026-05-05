import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
import { writeTaskMarkdownFile } from './task-markdown'
import type { PipelineDefinition, TaskDefinition } from '$lib/types/task-pipeline'

const tempDirs: string[] = []

function coreFixture() {
	const root = mkdtempSync(join(tmpdir(), 'assistant-task-pipelines-'))
	tempDirs.push(root)
	const coreTaskDir = join(root, 'tasks')
	const corePipelineDir = join(root, 'pipelines')
	const userTaskDir = join(root, 'user-tasks')
	const userPipelineDir = join(root, 'user-pipelines')
	mkdirSync(coreTaskDir)
	mkdirSync(corePipelineDir)
	mkdirSync(userTaskDir)
	mkdirSync(userPipelineDir)
	return { coreTaskDir, corePipelineDir, userTaskDir, userPipelineDir }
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
		const options = coreFixture()
		const draft = pipeline({ steps: [{ id: 'one', task: 'missing-task' }] })

		expect(() => savePipeline(draft, options)).not.toThrow()
		expect(() => savePipeline({ ...draft, enabled: true }, options)).toThrow(/missing task/)
	})

	it('rejects enabled pipelines with dependency cycles', () => {
		const options = coreFixture()
		saveTask(promptTask(), options)

		expect(() => savePipeline(pipeline({
			enabled: true,
			steps: [
				{ id: 'one', task: 'research-query', dependsOn: ['two'] },
				{ id: 'two', task: 'research-query', dependsOn: ['one'] },
			],
		}), options)).toThrow(/cycle/)
	})

	it('blocks deleting a task while any pipeline references it', () => {
		const options = coreFixture()
		saveTask(promptTask(), options)
		savePipeline(pipeline(), options)

		expect(() => deleteTask('research-query', options)).toThrow(/used by pipeline/)
		expect(getTask('research-query', options)).not.toBeNull()
	})

	it('blocks deleting a task referenced inside pipeline control flow', () => {
		const options = coreFixture()
		saveTask(promptTask(), options)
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
		}), options)

		expect(() => deleteTask('research-query', options)).toThrow(/used by pipeline/)
	})

	it('loads core and user definitions from files', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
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
		saveTask(promptTask(), options)
		savePipeline(pipeline(), options)

		expect(listTasks(options).map((task) => task.id)).toEqual(['core-task', 'research-query'])
		expect(listPipelines(options).map((item) => item.id)).toEqual(['core-pipeline', 'securities-research'])
		expect(getTask('core-task', options)).toMatchObject({ name: 'Core task' })
		expect(lintPipeline('core-pipeline', options)).toMatchObject({ ok: true })
	})

	it('keeps checked-in core pipeline JSON lint-clean', () => {
		expect(getTask('update-wiki-index')).toMatchObject({ type: 'shell' })
		for (const pipeline of listPipelines()) {
			expect(lintPipeline(pipeline.id), pipeline.id).toMatchObject({ ok: true, errors: [] })
		}
	})

	it('keeps core task and pipeline definitions read-only from app APIs', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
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

		expect(() => saveTask({ ...promptTask('core-task'), name: 'Edited core task' }, options)).toThrow(/core/)
		expect(() => deleteTask('core-task', options)).toThrow(/core/)
		expect(() => savePipeline({ ...pipeline({ id: 'core-pipeline' }), name: 'Edited core pipeline' }, options)).toThrow(/core/)
		expect(() => deletePipeline('core-pipeline', options)).toThrow(/core/)
	})
})

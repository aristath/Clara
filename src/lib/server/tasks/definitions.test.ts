import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
	deleteTask,
	lintTask,
	listTasks,
	saveTask,
} from './definitions'
import { writeTaskMarkdownFile } from './markdown'
import type { TaskDefinition } from '$lib/types/task'

const tempDirs: string[] = []

function coreFixture() {
	const root = mkdtempSync(join(tmpdir(), 'assistant-tasks-'))
	tempDirs.push(root)
	const coreTaskDir = join(root, 'tasks')
	const userTaskDir = join(root, 'user-tasks')
	mkdirSync(coreTaskDir)
	mkdirSync(userTaskDir)
	return { coreTaskDir, userTaskDir }
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

function task(overrides: Partial<TaskDefinition> = {}): TaskDefinition {
	return {
		id: 'securities-research',
		name: 'Securities research',
		enabled: false,
		schedule: null,
		steps: [{ id: 'one', type: 'prompt', config: { prompt: 'Research this.' } }],
		...overrides,
	}
}

describe('task definition storage guards', () => {
	it('rejects enabled tasks with dependency cycles', () => {
		const options = coreFixture()

		expect(() => saveTask(task({
			enabled: true,
			steps: [
				{ id: 'one', type: 'prompt', config: { prompt: 'one' }, dependsOn: ['two'] },
				{ id: 'two', type: 'prompt', config: { prompt: 'two' }, dependsOn: ['one'] },
			],
		}), options)).toThrow(/cycle/)
	})

	it('loads core and user task definitions from files', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
			id: 'core-task',
			name: 'Core task',
			enabled: true,
			schedule: null,
			schedulePolicy: { staleAfterSeconds: 3600 },
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})
		saveTask(task(), options)

		expect(listTasks(options).map((item) => item.id)).toEqual(['core-task', 'securities-research'])
		expect(lintTask('core-task', options)).toMatchObject({ ok: true })
	})

	it('keeps checked-in core task Markdown lint-clean', () => {
		for (const task of listTasks()) {
			expect(lintTask(task.id), task.id).toMatchObject({ ok: true, errors: [] })
		}
	})

	it('keeps core task definitions read-only from app APIs', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
			id: 'core-task',
			name: 'Core task',
			enabled: false,
			schedule: null,
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})

		expect(() => saveTask({ ...task({ id: 'core-task' }), name: 'Edited core task' }, options)).toThrow(/core/)
		expect(() => deleteTask('core-task', options)).toThrow(/core/)
	})
})

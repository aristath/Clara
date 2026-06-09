import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
	deleteTask,
	getTask,
	getTaskEntry,
	getTaskMarkdown,
	lintTask,
	listTasks,
	saveTask,
	saveTaskMarkdown,
} from './definitions'
import { writeTaskMarkdownFile } from './markdown'
import type { TaskDefinition, TaskStep } from '$lib/types/task'

const tempDirs: string[] = []

function coreFixture() {
	const root = mkdtempSync(join(tmpdir(), 'clara-tasks-'))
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

function findStep(steps: TaskStep[], id: string): TaskStep | null {
	for (const step of steps) {
		if (step.id === id) return step
		if (step.type === 'condition') {
			const found = findStep([...step.yes, ...step.no], id)
			if (found) return found
		}
		if (step.type === 'loop' || step.type === 'until') {
			const found = findStep(step.body, id)
			if (found) return found
		}
	}
	return null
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

	it('isolates malformed task files from valid task loading', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
			id: 'core-task',
			name: 'Core task',
			enabled: true,
			schedule: null,
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})
		saveTask(task(), options)
		writeFileSync(join(options.userTaskDir, 'broken.md'), 'not frontmatter\n', 'utf8')

		expect(listTasks(options).map((item) => item.id)).toEqual(['core-task', 'securities-research'])
		expect(getTask('broken', options)).toBeNull()
		expect(getTaskEntry('broken', options)).toMatchObject({
			id: 'broken',
			name: 'broken',
			invalid: true,
			source: 'user',
		})
		const lint = lintTask('broken', options)
		expect(lint?.ok).toBe(false)
		expect(lint?.errors[0]).toMatch(/must start with frontmatter/)
	})

	it('keeps checked-in core task Markdown lint-clean', () => {
		for (const task of listTasks()) {
			expect(lintTask(task.id), task.id).toMatchObject({ ok: true, errors: [] })
		}
	})

	it('saves edits to core tasks as user task overrides', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
			id: 'core-task',
			name: 'Core task',
			enabled: false,
			schedule: null,
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})

		const saved = saveTask({ ...task({ id: 'core-task' }), name: 'Edited core task' }, options)
		expect(saved).toMatchObject({ id: 'core-task', name: 'Edited core task' })
		expect(readFileSync(join(options.userTaskDir, 'core-task.md'), 'utf8')).toContain('name: "Edited core task"')
		expect(getTask('core-task', options)).toMatchObject({ id: 'core-task', name: 'Edited core task' })
		expect(listTasks(options).find((item) => item.id === 'core-task')).toMatchObject({ name: 'Edited core task' })
	})

	it('reads user task Markdown before core Markdown when both exist', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
			id: 'core-task',
			name: 'Core task',
			enabled: false,
			schedule: null,
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})

		saveTaskMarkdown('core-task', `---
name: "Local core task"
enabled: false
schedule: "17 */8 * * *"
---

--- step
id: "run"
type: "prompt"
---

Local overlay behavior.
`, options)

		expect(getTaskMarkdown('core-task', options)).toContain('name: "Local core task"')
		expect(getTask('core-task', options)).toMatchObject({
			id: 'core-task',
			name: 'Local core task',
			schedule: '17 */8 * * *',
		})
	})

	it('deletes only local task overrides for core tasks', () => {
		const options = coreFixture()
		writeTaskMarkdownFile(options.coreTaskDir, {
			id: 'core-task',
			name: 'Core task',
			enabled: false,
			schedule: null,
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})

		saveTask({ ...task({ id: 'core-task' }), name: 'Edited core task' }, options)
		expect(deleteTask('core-task', options)).toBe(true)
		expect(existsSync(join(options.userTaskDir, 'core-task.md'))).toBe(false)
		expect(getTask('core-task', options)).toMatchObject({ id: 'core-task', name: 'Core task' })
		expect(() => deleteTask('core-task', options)).toThrow(/core/)
	})

	it('marks soul-update reactions processed when review branches decline changes', () => {
		const task = getTask('soul-update')
		expect(task).not.toBeNull()

		// Folder-based tasks use an orchestrator — verify the orchestrator script handles all decline paths
		const source = getTaskMarkdown('soul-update')
		expect(source).not.toBeNull()
		expect(source).toContain('mark-processed.sh')
		// All three decline paths (no change, brief rejected, draft rejected) call mark-processed
		expect((source!.match(/mark-processed\.sh/g) || []).length).toBeGreaterThanOrEqual(3)
	})
})

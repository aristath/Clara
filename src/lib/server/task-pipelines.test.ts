import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
	deletePipeline,
	lintPipeline,
	listPipelines,
	savePipeline,
} from './task-pipelines'
import { writePipelineMarkdownFile } from './pipeline-markdown'
import type { PipelineDefinition } from '$lib/types/task-pipeline'

const tempDirs: string[] = []

function coreFixture() {
	const root = mkdtempSync(join(tmpdir(), 'assistant-task-pipelines-'))
	tempDirs.push(root)
	const corePipelineDir = join(root, 'pipelines')
	const userPipelineDir = join(root, 'user-pipelines')
	mkdirSync(corePipelineDir)
	mkdirSync(userPipelineDir)
	return { corePipelineDir, userPipelineDir }
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

function pipeline(overrides: Partial<PipelineDefinition> = {}): PipelineDefinition {
	return {
		id: 'securities-research',
		name: 'Securities research',
		enabled: false,
		schedule: null,
		steps: [{ id: 'one', type: 'prompt', config: { prompt: 'Research this.' } }],
		...overrides,
	}
}

describe('pipeline definition storage guards', () => {
	it('rejects enabled pipelines with dependency cycles', () => {
		const options = coreFixture()

		expect(() => savePipeline(pipeline({
			enabled: true,
			steps: [
				{ id: 'one', type: 'prompt', config: { prompt: 'one' }, dependsOn: ['two'] },
				{ id: 'two', type: 'prompt', config: { prompt: 'two' }, dependsOn: ['one'] },
			],
		}), options)).toThrow(/cycle/)
	})

	it('loads core and user pipeline definitions from files', () => {
		const options = coreFixture()
		writePipelineMarkdownFile(options.corePipelineDir, {
			id: 'core-pipeline',
			name: 'Core pipeline',
			enabled: true,
			schedule: null,
			schedulePolicy: { staleAfterSeconds: 3600 },
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})
		savePipeline(pipeline(), options)

		expect(listPipelines(options).map((item) => item.id)).toEqual(['core-pipeline', 'securities-research'])
		expect(lintPipeline('core-pipeline', options)).toMatchObject({ ok: true })
	})

	it('keeps checked-in core pipeline Markdown lint-clean', () => {
		for (const pipeline of listPipelines()) {
			expect(lintPipeline(pipeline.id), pipeline.id).toMatchObject({ ok: true, errors: [] })
		}
	})

	it('keeps core pipeline definitions read-only from app APIs', () => {
		const options = coreFixture()
		writePipelineMarkdownFile(options.corePipelineDir, {
			id: 'core-pipeline',
			name: 'Core pipeline',
			enabled: false,
			schedule: null,
			steps: [{ id: 'run', type: 'prompt', config: { prompt: 'Run core behavior.' } }],
		})

		expect(() => savePipeline({ ...pipeline({ id: 'core-pipeline' }), name: 'Edited core pipeline' }, options)).toThrow(/core/)
		expect(() => deletePipeline('core-pipeline', options)).toThrow(/core/)
	})
})

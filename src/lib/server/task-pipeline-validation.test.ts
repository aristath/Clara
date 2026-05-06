import { describe, expect, it } from 'vitest'
import {
	lintPipelineDefinition,
	validatePipelineDefinition,
	validateTaskDefinition,
} from './task-pipeline-validation'

describe('validateTaskDefinition', () => {
	it('validates a prompt task without versions or schemas', () => {
		const task = validateTaskDefinition({
			id: 'securities.research-query',
			name: 'Research query',
			type: 'prompt',
			timeout: 360,
			config: {
				prompt: 'Pick useful results.',
				outputType: 'json',
			},
		})

		expect(task).toEqual({
			id: 'securities.research-query',
			name: 'Research query',
			type: 'prompt',
			timeout: 360,
			config: {
				prompt: 'Pick useful results.',
				outputType: 'json',
			},
		})
		expect('version' in task).toBe(false)
	})

	it('validates a shell task and clamps timeout to seconds range', () => {
		const task = validateTaskDefinition({
			id: 'fetch-universe',
			name: 'Fetch universe',
			type: 'shell',
			timeout: 9999,
			config: { command: 'node scripts/fetch-universe.mjs', cwd: '/tmp' },
		})

		expect(task.timeout).toBe(3600)
		expect(task.config).toEqual({ command: 'node scripts/fetch-universe.mjs', cwd: '/tmp' })
	})

	it('rejects unknown task types', () => {
		expect(() => validateTaskDefinition({
			id: 'bad',
			name: 'Bad',
			type: 'http',
			config: {},
		})).toThrow(/type/)
	})
})

describe('validatePipelineDefinition', () => {
	const task = validateTaskDefinition({
		id: 'research-query',
		name: 'Research query',
		type: 'prompt',
		config: { prompt: 'Research this.' },
	})

	it('validates pipeline steps that reference task ids directly', () => {
		const pipeline = validatePipelineDefinition({
			id: 'securities-research',
			name: 'Securities research',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'example-us', task: 'research-query', inputs: { symbol: 'EXAMPLE.US' } },
			],
		})

		expect(pipeline.steps[0]).toEqual({
			id: 'example-us',
			task: 'research-query',
			inputs: { symbol: 'EXAMPLE.US' },
		})
	})

	it('validates lightweight control-flow steps', () => {
		const pipeline = validatePipelineDefinition({
			id: 'memory-review',
			name: 'Memory review',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'collect', task: 'research-query' },
				{
					type: 'loop',
					id: 'review-each',
					stepId: 'collect',
					parseAs: 'json-array',
					concurrency: 1,
					body: [
						{ id: 'extract', task: 'research-query' },
						{
							type: 'condition',
							id: 'has-memory',
							question: 'Was a memory extracted?',
							yes: [{ id: 'store', task: 'research-query' }],
							no: [],
						},
					],
				},
			],
		})

		expect(pipeline.steps[1]).toMatchObject({
			type: 'loop',
			id: 'review-each',
			stepId: 'collect',
			body: [
				{ id: 'extract', task: 'research-query' },
				{ type: 'condition', id: 'has-memory' },
			],
		})
	})

	it('validates inline prompt, MAGI, and shell steps', () => {
		const pipeline = validatePipelineDefinition({
			id: 'inline',
			name: 'Inline',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'pick', type: 'prompt', config: { prompt: 'Pick one.', outputType: 'json' } },
				{ id: 'review', type: 'magi', config: { prompt: 'Review it.' } },
				{ id: 'fetch', type: 'shell', timeout: 30, config: { command: 'node scripts/fetch.mjs', cwd: '@/' } },
			],
		})

		expect(pipeline.steps).toMatchObject([
			{ id: 'pick', type: 'prompt', config: { prompt: 'Pick one.', outputType: 'json' } },
			{ id: 'review', type: 'magi', config: { prompt: 'Review it.' } },
			{ id: 'fetch', type: 'shell', config: { command: 'node scripts/fetch.mjs', cwd: '@/' } },
		])
	})

	it('rejects present steps values that are not arrays', () => {
		expect(() => validatePipelineDefinition({
			id: 'bad-steps',
			name: 'Bad steps',
			enabled: false,
			schedule: null,
			steps: {},
		})).toThrow(/steps must be an array/)

		expect(() => validatePipelineDefinition({
			id: 'null-steps',
			name: 'Null steps',
			enabled: false,
			schedule: null,
			steps: null,
		})).toThrow(/steps must be an array/)
	})

	it('lints missing task references', () => {
		const pipeline = validatePipelineDefinition({
			id: 'securities-research',
			name: 'Securities research',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'one', task: 'missing-task' },
			],
		})

		expect(lintPipelineDefinition(pipeline, [task])).toMatchObject({
			ok: false,
			errors: ['Step "one" references missing task "missing-task"'],
		})
	})

	it('lints nested task and loop references', () => {
		const pipeline = validatePipelineDefinition({
			id: 'nested-missing',
			name: 'Nested missing',
			enabled: false,
			schedule: null,
			steps: [
				{
					type: 'loop',
					id: 'review-each',
					stepId: 'collect',
					parseAs: 'json-array',
					body: [{ id: 'extract', task: 'missing-task' }],
				},
			],
		})

		const result = lintPipelineDefinition(pipeline, [task])
		expect(result.ok).toBe(false)
		expect(result.errors).toEqual([
			'Step "extract" references missing task "missing-task"',
			'Loop "review-each" references missing source step "collect"',
		])
	})

	it('lints dependency cycles', () => {
		const pipeline = validatePipelineDefinition({
			id: 'cycle',
			name: 'Cycle',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'one', task: 'research-query', dependsOn: ['two'] },
				{ id: 'two', task: 'research-query', dependsOn: ['one'] },
			],
		})

		const result = lintPipelineDefinition(pipeline, [task])
		expect(result.ok).toBe(false)
		expect(result.errors.join('\n')).toMatch(/cycle/)
	})
})

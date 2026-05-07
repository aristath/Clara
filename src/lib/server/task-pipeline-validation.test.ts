import { describe, expect, it } from 'vitest'
import {
	lintPipelineDefinition,
	validatePipelineDefinition,
} from './task-pipeline-validation'

describe('validatePipelineDefinition', () => {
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

	it('validates lightweight control-flow steps', () => {
		const pipeline = validatePipelineDefinition({
			id: 'memory-review',
			name: 'Memory review',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'collect', type: 'prompt', config: { prompt: 'Collect windows.', outputType: 'json' } },
				{
					type: 'loop',
					id: 'review-each',
					stepId: 'collect',
					parseAs: 'json-array',
					concurrency: 1,
					body: [
						{ id: 'extract', type: 'prompt', config: { prompt: 'Extract memory.' } },
						{
							type: 'condition',
							id: 'has-memory',
							question: 'Was a memory extracted?',
							yes: [{ id: 'store', type: 'shell', config: { command: 'echo {{extract.output}}' } }],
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
				{ id: 'extract', type: 'prompt' },
				{ type: 'condition', id: 'has-memory' },
			],
		})
	})

	it('rejects steps that omit type instead of treating them as external task references', () => {
		expect(() => validatePipelineDefinition({
			id: 'old-task-ref',
			name: 'Old task ref',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'one', task: 'legacy-task' },
			],
		})).toThrow(/type must be/)
	})

	it('rejects explicit legacy task step types', () => {
		expect(() => validatePipelineDefinition({
			id: 'old-task-ref',
			name: 'Old task ref',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'one', type: 'task', task: 'legacy-task' },
			],
		})).toThrow(/steps\[0\]\.type must be/)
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

	it('lints loop source references', () => {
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
					body: [{ id: 'extract', type: 'prompt', config: { prompt: 'Extract.' } }],
				},
			],
		})

		const result = lintPipelineDefinition(pipeline)
		expect(result.ok).toBe(false)
		expect(result.errors).toEqual([
			'Loop "review-each" references missing source step "collect"',
		])
	})

	it('rejects unknown loop parse modes', () => {
		expect(() => validatePipelineDefinition({
			id: 'bad-loop',
			name: 'Bad loop',
			enabled: false,
			schedule: null,
			steps: [
				{
					type: 'loop',
					id: 'review-each',
					stepId: 'collect',
					parseAs: 'json',
					body: [],
				},
			],
		})).toThrow(/parseAs must be "lines" or "json-array"/)
	})

	it('lints dependency cycles', () => {
		const pipeline = validatePipelineDefinition({
			id: 'cycle',
			name: 'Cycle',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'one', type: 'prompt', config: { prompt: 'one' }, dependsOn: ['two'] },
				{ id: 'two', type: 'prompt', config: { prompt: 'two' }, dependsOn: ['one'] },
			],
		})

		const result = lintPipelineDefinition(pipeline)
		expect(result.ok).toBe(false)
		expect(result.errors.join('\n')).toMatch(/cycle/)
	})
})

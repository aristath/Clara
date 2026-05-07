import { describe, expect, it } from 'vitest'
import { pipelineToExecutionTarget } from './pipeline-executor'
import type { PipelineDefinition } from '$lib/types/task-pipeline'

function pipeline(overrides: Partial<PipelineDefinition> = {}): PipelineDefinition {
	return {
		id: 'demo',
		name: 'Demo',
		enabled: false,
		schedule: null,
		steps: [],
		...overrides,
	}
}

describe('pipelineToExecutionTarget', () => {
	it('executes inline prompt and shell steps directly', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'pick', type: 'prompt', label: 'Pick', config: { prompt: 'Pick one.', outputType: 'json' } },
				{ id: 'fetch', type: 'shell', timeout: 45, config: { command: 'node scripts/fetch.mjs', cwd: '@/' } },
			],
		}))

		expect(target.steps).toEqual([
			{
				type: 'prompt',
				id: 'pick',
				label: 'Pick',
				config: { prompt: 'Pick one.', outputType: 'json' },
			},
			{
				type: 'shell',
				id: 'fetch',
				label: 'fetch',
				timeout: 45,
				config: { command: 'node scripts/fetch.mjs', cwd: '@/', timeout: 45 },
			},
		])
	})

	it('orders sibling steps by local dependencies', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'second', type: 'prompt', dependsOn: ['first'], config: { prompt: 'second' } },
				{ id: 'first', type: 'prompt', config: { prompt: 'first' } },
			],
		}))

		expect(target.steps.map((step) => step.id)).toEqual(['first', 'second'])
	})

	it('preserves control-flow blocks around inline steps', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'collect', type: 'prompt', config: { prompt: 'Collect items.', outputType: 'json' } },
				{
					type: 'loop',
					id: 'each',
					stepId: 'collect',
					parseAs: 'json-array',
					concurrency: 1,
					body: [
						{
							type: 'condition',
							id: 'has-item',
							question: 'Is there an item?',
							yes: [{ id: 'run', type: 'shell', config: { command: 'echo {{item}}' } }],
							no: [],
						},
					],
				},
			],
		}))

		expect(target.steps[1]).toMatchObject({
			type: 'loop',
			id: 'each',
			config: { stepId: 'collect', parseAs: 'json-array', concurrency: 1 },
			body: [
				{
					type: 'condition',
					id: 'has-item',
					config: { question: 'Is there an item?' },
					yes: [{ type: 'shell', id: 'run', config: { command: 'echo {{item}}' } }],
					no: [],
				},
			],
		})
	})
})

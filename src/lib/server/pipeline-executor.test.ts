import { describe, expect, it } from 'vitest'
import { pipelineToWorkflow } from './pipeline-executor'
import type { PipelineDefinition, TaskDefinition } from '$lib/types/task-pipeline'

const tasks: TaskDefinition[] = [
	{
		id: 'say-hello',
		name: 'Say hello',
		type: 'prompt',
		timeout: 12,
		config: { prompt: 'Hello {{name.output}}' },
	},
	{
		id: 'run-command',
		name: 'Run command',
		type: 'shell',
		timeout: 30,
		config: { command: 'echo {{value.output}}' },
	},
]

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

describe('pipelineToWorkflow', () => {
	it('converts task references into executable workflow steps', () => {
		const workflow = pipelineToWorkflow(pipeline({
			steps: [
				{ id: 'hello', task: 'say-hello', inputs: { name: 'Ada' } },
				{ id: 'shell', task: 'run-command', dependsOn: ['hello'], inputs: { value: '{{hello.output}}' } },
			],
		}), tasks)

		expect(workflow.steps).toEqual([
			{
				type: 'prompt',
				id: 'hello',
				label: 'Say hello',
				timeout: 12,
				config: { prompt: 'Hello Ada' },
			},
			{
				type: 'shell',
				id: 'shell',
				label: 'Run command',
				timeout: 30,
				config: { command: 'echo {{hello.output}}', timeout: 30 },
			},
		])
	})

	it('orders sibling steps by local dependencies', () => {
		const workflow = pipelineToWorkflow(pipeline({
			steps: [
				{ id: 'second', task: 'say-hello', dependsOn: ['first'] },
				{ id: 'first', task: 'say-hello' },
			],
		}), tasks)

		expect(workflow.steps.map((step) => step.id)).toEqual(['first', 'second'])
	})

	it('preserves control-flow blocks around task references', () => {
		const workflow = pipelineToWorkflow(pipeline({
			steps: [
				{ id: 'collect', task: 'say-hello' },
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
							yes: [{ id: 'run', task: 'run-command' }],
							no: [],
						},
					],
				},
			],
		}), tasks)

		expect(workflow.steps[1]).toMatchObject({
			type: 'loop',
			id: 'each',
			config: { stepId: 'collect', parseAs: 'json-array', concurrency: 1 },
			body: [
				{
					type: 'condition',
					id: 'has-item',
					config: { question: 'Is there an item?' },
					yes: [{ type: 'shell', id: 'run' }],
					no: [],
				},
			],
		})
	})

	it('throws when a task reference is missing', () => {
		expect(() => pipelineToWorkflow(pipeline({
			steps: [{ id: 'missing', task: 'nope' }],
		}), tasks)).toThrow(/missing task/)
	})
})

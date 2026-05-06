import { describe, expect, it } from 'vitest'
import { pipelineToExecutionTarget } from './pipeline-executor'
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
	{
		id: 'store-memory',
		name: 'Store memory',
		type: 'shell',
		timeout: 30,
		config: { command: "cat <<'EOF'\n{{memory.output}}\nEOF" },
	},
	{
		id: 'store-memory-json',
		name: 'Store memory JSON',
		type: 'shell',
		timeout: 30,
		config: { command: 'memory = {{memory.json}}' },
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

describe('pipelineToExecutionTarget', () => {
	it('converts task references into executable target steps', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'hello', task: 'say-hello', inputs: { name: 'Ada' } },
				{ id: 'shell', task: 'run-command', dependsOn: ['hello'], inputs: { value: '{{hello.output}}' } },
			],
		}), tasks)

		expect(target.steps).toEqual([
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
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'second', task: 'say-hello', dependsOn: ['first'] },
				{ id: 'first', task: 'say-hello' },
			],
		}), tasks)

		expect(target.steps.map((step) => step.id)).toEqual(['first', 'second'])
	})

	it('preserves control-flow blocks around task references', () => {
		const target = pipelineToExecutionTarget(pipeline({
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

		expect(target.steps[1]).toMatchObject({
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

	it('allows loop items to flow through task inputs', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'collect', task: 'say-hello' },
				{
					type: 'loop',
					id: 'each',
					stepId: 'collect',
					parseAs: 'json-array',
					body: [
						{
							id: 'store',
							task: 'store-memory',
							inputs: { memory: '{{item}}' },
						},
					],
				},
			],
		}), tasks)

		expect(target.steps[1]).toMatchObject({
			type: 'loop',
			body: [
				{
					type: 'shell',
					id: 'store',
					config: { command: "cat <<'EOF'\n{{item}}\nEOF", timeout: 30 },
				},
			],
		})
	})

	it('preserves item JSON references through task inputs', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'collect', task: 'say-hello' },
				{
					type: 'loop',
					id: 'each',
					stepId: 'collect',
					parseAs: 'json-array',
					body: [
						{
							id: 'store',
							task: 'store-memory-json',
							inputs: { memory: '{{item.name}}' },
						},
					],
				},
			],
		}), tasks)

		expect(target.steps[1]).toMatchObject({
			type: 'loop',
			body: [
				{
					type: 'shell',
					id: 'store',
					config: { command: 'memory = {{item.name.json}}', timeout: 30 },
				},
			],
		})
	})

	it('preserves JSON field references through task inputs', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{
					id: 'store',
					task: 'store-memory-json',
					inputs: { memory: '{{save-thesis.memory}}' },
				},
			],
		}), tasks)

		expect(target.steps[0]).toMatchObject({
			type: 'shell',
			config: { command: 'memory = {{save-thesis.memory.json}}', timeout: 30 },
		})
	})

	it('throws when a task reference is missing', () => {
		expect(() => pipelineToExecutionTarget(pipeline({
			steps: [{ id: 'missing', task: 'nope' }],
		}), tasks)).toThrow(/missing task/)
	})

	it('executes inline prompt and shell pipeline steps', () => {
		const target = pipelineToExecutionTarget(pipeline({
			steps: [
				{ id: 'pick', type: 'prompt', label: 'Pick', config: { prompt: 'Pick one.', outputType: 'json' } },
				{ id: 'fetch', type: 'shell', timeout: 45, config: { command: 'node scripts/fetch.mjs', cwd: '@/' } },
			],
		}), tasks)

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
})

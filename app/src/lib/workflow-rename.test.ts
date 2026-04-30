import { describe, it, expect } from 'vitest';
import type { FlowStep } from './types/workflow';
import { renameStepId } from './workflow-rename';

describe('renameStepId', () => {
	it('renames a prompt step and preserves outputType', () => {
		const steps: FlowStep[] = [
			{
				type: 'prompt',
				id: 'old',
				label: 'L',
				config: { prompt: 'hello', outputType: 'json' }
			}
		];
		const out = renameStepId(steps, 'old', 'new');
		expect(out[0]).toMatchObject({
			id: 'new',
			config: { prompt: 'hello', outputType: 'json' }
		});
	});

	it('renames a magi step and preserves outputType', () => {
		const steps: FlowStep[] = [
			{
				type: 'magi',
				id: 'old',
				label: 'L',
				config: { prompt: 'eval', outputType: 'json' }
			}
		];
		const out = renameStepId(steps, 'old', 'new');
		expect(out[0]).toMatchObject({
			id: 'new',
			config: { prompt: 'eval', outputType: 'json' }
		});
	});

	it('renames a loop step and preserves concurrency + parseAs', () => {
		const steps: FlowStep[] = [
			{
				type: 'loop',
				id: 'old',
				label: 'L',
				config: { stepId: 'src', parseAs: 'json-array', concurrency: 5 },
				body: []
			}
		];
		const out = renameStepId(steps, 'old', 'new');
		expect(out[0]).toMatchObject({
			id: 'new',
			config: { stepId: 'src', parseAs: 'json-array', concurrency: 5 }
		});
	});

	it('updates loop source stepId when it matches the renamed id', () => {
		const steps: FlowStep[] = [
			{
				type: 'loop',
				id: 'lp',
				label: 'L',
				config: { stepId: 'src', parseAs: 'json-array', concurrency: 3 },
				body: []
			}
		];
		const out = renameStepId(steps, 'src', 'src2') as Extract<FlowStep, { type: 'loop' }>[];
		expect(out[0].config.stepId).toBe('src2');
		expect(out[0].config.concurrency).toBe(3);
	});

	it('renames an until step and preserves maxIterations + rewrites condition refs', () => {
		const steps: FlowStep[] = [
			{
				type: 'until',
				id: 'old',
				label: 'L',
				config: { condition: 'Did {{src.output}} approve?', maxIterations: 7 },
				body: []
			}
		];
		const out = renameStepId(steps, 'src', 'new-src') as Extract<FlowStep, { type: 'until' }>[];
		expect(out[0].config.condition).toBe('Did {{new-src.output}} approve?');
		expect(out[0].config.maxIterations).toBe(7);
	});

	it('rewrites references inside a shell command and cwd', () => {
		const steps: FlowStep[] = [
			{
				type: 'shell',
				id: 's',
				label: 'L',
				config: { command: 'rm -rf /tmp/{{src.output}}/log', cwd: '/data/{{src.output}}', timeout: 60 }
			}
		];
		const out = renameStepId(steps, 'src', 'src2') as Extract<FlowStep, { type: 'shell' }>[];
		expect(out[0].config.command).toBe('rm -rf /tmp/{{src2.output}}/log');
		expect(out[0].config.cwd).toBe('/data/{{src2.output}}');
		expect(out[0].config.timeout).toBe(60);
	});

	it('rewrites references inside a condition step', () => {
		const steps: FlowStep[] = [
			{
				type: 'condition',
				id: 'c',
				label: 'L',
				config: { question: 'Is {{src.output}} ok?' },
				yes: [],
				no: []
			}
		];
		const out = renameStepId(steps, 'src', 'src2') as Extract<FlowStep, { type: 'condition' }>[];
		expect(out[0].config.question).toBe('Is {{src2.output}} ok?');
	});

	it('recurses into condition.yes / .no and loop.body', () => {
		const steps: FlowStep[] = [
			{
				type: 'condition',
				id: 'c',
				label: 'L',
				config: { question: 'q' },
				yes: [
					{ type: 'prompt', id: 'old', label: 'L', config: { prompt: '{{old.output}}' } }
				],
				no: [
					{
						type: 'loop',
						id: 'lp',
						label: 'L',
						config: { stepId: 'old', parseAs: 'lines' },
						body: [
							{ type: 'prompt', id: 'inner', label: 'L', config: { prompt: '{{old.output}}' } }
						]
					}
				]
			}
		];
		const out = renameStepId(steps, 'old', 'new') as Extract<FlowStep, { type: 'condition' }>[];
		const yesPrompt = out[0].yes[0] as Extract<FlowStep, { type: 'prompt' }>;
		expect(yesPrompt.id).toBe('new');
		expect(yesPrompt.config.prompt).toBe('{{new.output}}');

		const loop = out[0].no[0] as Extract<FlowStep, { type: 'loop' }>;
		expect(loop.config.stepId).toBe('new');
		const innerPrompt = loop.body[0] as Extract<FlowStep, { type: 'prompt' }>;
		expect(innerPrompt.config.prompt).toBe('{{new.output}}');
	});
});

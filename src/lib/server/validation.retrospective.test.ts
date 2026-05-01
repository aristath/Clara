import { describe, it, expect } from 'vitest';
import { validateWorkflow } from './validation';

const baseWorkflow = (steps: unknown[]) => ({
	id: 'test-wf',
	name: 'Test',
	schedule: null,
	enabled: false,
	steps,
});

describe('validateFlowStep — retrospective field', () => {
	it('omits retrospective when not set on a prompt step', () => {
		const wf = validateWorkflow(
			baseWorkflow([{ type: 'prompt', id: 'a', label: 'A', config: { prompt: 'hi' } }]),
		);
		expect((wf.steps[0] as { retrospective?: boolean }).retrospective).toBeUndefined();
	});

	it('preserves retrospective: true on a prompt step', () => {
		const wf = validateWorkflow(
			baseWorkflow([
				{ type: 'prompt', id: 'a', label: 'A', retrospective: true, config: { prompt: 'hi' } },
			]),
		);
		expect((wf.steps[0] as { retrospective?: boolean }).retrospective).toBe(true);
	});

	it('treats retrospective: false as omitted (default state)', () => {
		const wf = validateWorkflow(
			baseWorkflow([
				{ type: 'prompt', id: 'a', label: 'A', retrospective: false, config: { prompt: 'hi' } },
			]),
		);
		expect((wf.steps[0] as { retrospective?: boolean }).retrospective).toBeUndefined();
	});

	it('treats non-boolean retrospective as omitted', () => {
		const wf = validateWorkflow(
			baseWorkflow([
				{ type: 'prompt', id: 'a', label: 'A', retrospective: 'yes', config: { prompt: 'hi' } },
			]),
		);
		expect((wf.steps[0] as { retrospective?: boolean }).retrospective).toBeUndefined();
	});

	it('preserves retrospective on every step type', () => {
		const wf = validateWorkflow(
			baseWorkflow([
				{ type: 'prompt', id: 'a', label: 'A', retrospective: true, config: { prompt: 'p' } },
				{
					type: 'condition',
					id: 'b',
					label: 'B',
					retrospective: true,
					config: { question: 'q' },
					yes: [],
					no: [],
				},
				{
					type: 'loop',
					id: 'c',
					label: 'C',
					retrospective: true,
					config: { stepId: 'a', parseAs: 'json-array' },
					body: [],
				},
				{
					type: 'until',
					id: 'd',
					label: 'D',
					retrospective: true,
					config: { condition: 'q', maxIterations: 3 },
					body: [],
				},
				{ type: 'magi', id: 'e', label: 'E', retrospective: true, config: { prompt: 'p' } },
				{ type: 'shell', id: 'f', label: 'F', retrospective: true, config: { command: 'echo hi' } },
			]),
		);
		for (const step of wf.steps) {
			expect((step as { retrospective?: boolean }).retrospective).toBe(true);
		}
	});

	it('preserves retrospective on nested steps inside a loop body', () => {
			const wf = validateWorkflow(
				baseWorkflow([
					{ type: 'prompt', id: 'a', label: 'A', config: { prompt: '[]' } },
					{
						type: 'loop',
					id: 'lp',
					label: 'L',
					config: { stepId: 'a', parseAs: 'json-array' },
					body: [
						{ type: 'prompt', id: 'inner', label: 'In', retrospective: true, config: { prompt: 'p' } },
					],
				},
				]),
			);
			const loop = wf.steps[1] as { type: 'loop'; body: { retrospective?: boolean }[] };
			expect(loop.body[0].retrospective).toBe(true);
		});
});

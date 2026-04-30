import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateWorkflow } from './validation';

const FILE = join(process.cwd(), 'data', 'workflows', 'post-run-retrospective.json');

describe('post-run-retrospective workflow', () => {
	it('validates against the current schema', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		expect(wf.id).toBe('post-run-retrospective');
	});

	it('cleanup is a deterministic shell step (not an LLM prompt)', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		const cleanup = wf.steps.find((s) => s.id === 'cleanup');
		expect(cleanup?.type).toBe('shell');
		if (cleanup?.type === 'shell') {
			expect(cleanup.config.command).toContain('rm -rf');
			expect(cleanup.config.command).toContain('{{run_id.output}}');
		}
	});

	it('review-loop body ends on a condition (no longer ends on file save)', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		// Walk to the until step
		const skillBranch = (wf.steps.find((s) => s.id === 'skill-recommended') as Extract<
			import('$lib/types/workflow').FlowStep,
			{ type: 'condition' }
		>).yes;
		const magiBranch = (skillBranch.find((s) => s.id === 'magi-approves-creation') as Extract<
			import('$lib/types/workflow').FlowStep,
			{ type: 'condition' }
		>).yes;
		const untilStep = magiBranch.find((s) => s.id === 'review-loop') as Extract<
			import('$lib/types/workflow').FlowStep,
			{ type: 'until' }
		>;
		const last = untilStep.body[untilStep.body.length - 1];
		expect(last.type).toBe('condition');
		expect(last.id).toBe('review-approved');
	});
});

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

	it('analyze prompt is scoped to a single step (not the whole run)', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		const analyze = wf.steps.find((s) => s.id === 'analyze');
		expect(analyze?.type).toBe('prompt');
		if (analyze?.type === 'prompt') {
			// Inputs the executor injects when firing per-step retrospective
			expect(analyze.config.prompt).toContain('{{step_id.output}}');
			expect(analyze.config.prompt).toContain('{{step_label.output}}');
			expect(analyze.config.prompt).toContain('{{step_log_path.output}}');
			expect(analyze.config.prompt).toContain('{{run_id.output}}');
			expect(analyze.config.prompt).toContain('{{step_path.output}}');
		}
	});

	it('cleanup is a shell step that removes only THIS step\'s log dir', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		const cleanup = wf.steps.find((s) => s.id === 'cleanup');
		expect(cleanup?.type).toBe('shell');
		if (cleanup?.type === 'shell') {
			expect(cleanup.config.command).toContain('rm -rf');
			// Targets the per-step path, not the whole-run dir
			expect(cleanup.config.command).toContain('{{step_log_path.output}}');
			expect(cleanup.config.command).not.toContain('{{run_id.output}}');
		}
	});

	it('review-loop body still ends on a condition (no longer ends on file save)', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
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

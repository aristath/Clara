import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateWorkflow } from './validation';
import type { FlowStep } from '$lib/types/workflow';

const FILE = join(process.cwd(), 'data', 'workflows', 'reindex-wikis.json');

describe('reindex-wikis workflow', () => {
	it('validates against the current schema', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		expect(wf.id).toBe('reindex-wikis');
		expect(wf.schedule).toBe('0 * * * *');
		expect(wf.enabled).toBe(true);
	});

	it('contains only deterministic shell steps (no LLM)', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		for (const step of wf.steps as FlowStep[]) {
			expect(step.type).toBe('shell');
		}
	});

	it('runs qmd update before qmd embed', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		const cmds = (wf.steps as Extract<FlowStep, { type: 'shell' }>[]).map(
			(s) => s.config.command,
		);
		expect(cmds[0]).toMatch(/qmd update/);
		expect(cmds[1]).toMatch(/qmd embed/);
	});

	it('prepends ~/.npm-global/bin to PATH so the qmd binary is reachable', () => {
		const raw = JSON.parse(readFileSync(FILE, 'utf-8'));
		const wf = validateWorkflow(raw);
		for (const step of wf.steps as Extract<FlowStep, { type: 'shell' }>[]) {
			expect(step.config.command).toContain('$HOME/.npm-global/bin');
		}
	});
});

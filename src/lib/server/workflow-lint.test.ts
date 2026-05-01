import { describe, expect, it } from 'vitest';
import { lintWorkflow } from './workflow-lint';
import type { Settings } from './settings';
import type { Workflow } from '$lib/types/workflow';

const settings: Settings = {
	llmBaseUrl: 'http://localhost:8080/v1',
	llmApiKey: 'local',
	defaultModel: 'qwen',
	contextSize: 0,
	workspace: '~/.assistant',
	mcpServers: [],
};

describe('lintWorkflow', () => {
	it('warns about empty workflow content', () => {
		const workflow: Workflow = { id: 'w', name: 'W', enabled: false, schedule: null, steps: [] };
		const result = lintWorkflow(workflow, settings);
		expect(result.ok).toBe(true);
		expect(result.warnings).toContain('Workflow has no steps.');
	});

	it('errors when no model is configured', () => {
		const workflow: Workflow = { id: 'w', name: 'W', enabled: false, schedule: null, steps: [] };
		const result = lintWorkflow(workflow, { ...settings, defaultModel: '' });
		expect(result.ok).toBe(false);
		expect(result.errors).toContain('No default model is configured.');
	});
});

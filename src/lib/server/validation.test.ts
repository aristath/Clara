import { describe, it, expect } from 'vitest';
import { validateSettings, validateWorkflow } from './validation';
import { WORKSPACE_DIR } from './workspace';

describe('validateSettings — postRunHook round-trip', () => {
	it('preserves postRunHook when present in input', () => {
		const result = validateSettings({
			llmBaseUrl: 'http://localhost:8080/v1',
			llmApiKey: 'local',
			defaultModel: 'qwen',
			contextSize: 0,
			mcpServers: [],
			postRunHook: { workflowId: 'post-run-retrospective' }
		});
		expect(result.postRunHook).toEqual({ workflowId: 'post-run-retrospective' });
	});

	it('omits postRunHook when not present in input', () => {
		const result = validateSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			mcpServers: []
		});
		expect(result.postRunHook).toBeUndefined();
	});

	it('throws when postRunHook is malformed', () => {
		expect(() =>
			validateSettings({
				llmBaseUrl: '',
				llmApiKey: '',
				defaultModel: '',
				contextSize: 0,
				mcpServers: [],
				postRunHook: { workflowId: 123 }
			})
		).toThrow();
	});
});

describe('validateSettings — workspace', () => {
	it('defaults to WORKSPACE_DIR when not provided', () => {
		const result = validateSettings({
			llmBaseUrl: '', llmApiKey: '', defaultModel: '',
			contextSize: 0, mcpServers: [],
		});
		expect(result.workspace).toBe(WORKSPACE_DIR);
	});

	it('preserves a configured workspace path', () => {
		const result = validateSettings({
			llmBaseUrl: '', llmApiKey: '', defaultModel: '',
			contextSize: 0, mcpServers: [],
			workspace: '/data/custom-workspace',
		});
		expect(result.workspace).toBe('/data/custom-workspace');
	});

	it('falls back to WORKSPACE_DIR for empty / whitespace strings', () => {
		const result = validateSettings({
			llmBaseUrl: '', llmApiKey: '', defaultModel: '',
			contextSize: 0, mcpServers: [],
			workspace: '   ',
		});
		expect(result.workspace).toBe(WORKSPACE_DIR);
	});
});

describe('validateSettings — memoryContext', () => {
	it('preserves memory context settings when present', () => {
		const result = validateSettings({
			llmBaseUrl: '', llmApiKey: '', defaultModel: '',
			contextSize: 0, mcpServers: [],
			memoryContext: {
				enabled: false,
				limit: 6,
				minScore: 0.42,
				maxChars: 1800,
				timeoutMs: 1200,
			},
		});

		expect(result.memoryContext).toEqual({
			enabled: false,
			limit: 6,
			minScore: 0.42,
			maxChars: 1800,
			timeoutMs: 1200,
		});
	});
});

describe('validateWorkflow — loop references', () => {
	const base = {
		id: 'wf',
		name: 'Workflow',
		enabled: false,
		schedule: null,
	};

	it('accepts loops that reference an earlier step', () => {
		const result = validateWorkflow({
			...base,
			steps: [
				{ type: 'prompt', id: 'source', label: 'Source', config: { prompt: '[]' } },
				{ type: 'loop', id: 'loop', label: 'Loop', config: { stepId: 'source', parseAs: 'json-array' }, body: [] },
			],
		});
		expect(result.steps).toHaveLength(2);
	});

	it('rejects loops that reference missing or later steps', () => {
		expect(() => validateWorkflow({
			...base,
			steps: [
				{ type: 'loop', id: 'loop', label: 'Loop', config: { stepId: 'later', parseAs: 'json-array' }, body: [] },
				{ type: 'prompt', id: 'later', label: 'Later', config: { prompt: '[]' } },
			],
		})).toThrow(/references unknown or later step "later"/);
	});
});

describe('validateWorkflow — step timeout', () => {
	const base = {
		id: 'wf',
		name: 'Workflow',
		enabled: false,
		schedule: null,
	};

	it('preserves a top-level step timeout in seconds', () => {
		const result = validateWorkflow({
			...base,
			steps: [
				{ type: 'prompt', id: 'source', label: 'Source', timeout: 90, config: { prompt: '[]' } },
			],
		});
		expect(result.steps[0].timeout).toBe(90);
	});

	it('clamps step timeout to the supported range', () => {
		const result = validateWorkflow({
			...base,
			steps: [
				{ type: 'prompt', id: 'low', label: 'Low', timeout: -5, config: { prompt: '[]' } },
				{ type: 'prompt', id: 'high', label: 'High', timeout: 9999, config: { prompt: '[]' } },
			],
		});
		expect(result.steps[0].timeout).toBe(0);
		expect(result.steps[1].timeout).toBe(3600);
	});
});

describe('validateWorkflow — schedule policy', () => {
	const base = {
		id: 'wf',
		name: 'Workflow',
		enabled: true,
		schedule: null,
		steps: [],
	};

	it('preserves stale-after idle scheduling policy', () => {
		const result = validateWorkflow({
			...base,
			schedulePolicy: {
				staleAfterSeconds: 43_200,
				runWhen: 'idle',
				priority: 5,
			},
		});

		expect(result.schedulePolicy).toEqual({
			staleAfterSeconds: 43_200,
			runWhen: 'idle',
			priority: 5,
		});
	});

	it('accepts snake-case aliases for manually edited workflows', () => {
		const result = validateWorkflow({
			...base,
			schedule_policy: {
				stale_after_seconds: 600,
				run_when: 'immediate',
			},
		});

		expect(result.schedulePolicy).toEqual({
			staleAfterSeconds: 600,
			runWhen: 'immediate',
		});
	});

	it('rejects unknown runWhen values', () => {
		expect(() => validateWorkflow({
			...base,
			schedulePolicy: {
				staleAfterSeconds: 600,
				runWhen: 'busy',
			},
		})).toThrow(/schedulePolicy\.runWhen/);
	});
});

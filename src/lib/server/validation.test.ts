import { describe, it, expect } from 'vitest';
import { validateSettings } from './validation';
import { WORKSPACE_DIR } from './workspace';

describe('validateSettings — postRunHook round-trip', () => {
	it('preserves postRunHook when present in input', () => {
		const result = validateSettings({
			llmBaseUrl: 'http://localhost:8080/v1',
			llmApiKey: 'local',
			defaultModel: 'qwen',
			contextSize: 0,
			mcpServers: [],
			postRunHook: { pipelineId: 'post-run-retrospective' }
		});
		expect(result.postRunHook).toEqual({ pipelineId: 'post-run-retrospective' });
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
				postRunHook: { pipelineId: 123 }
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

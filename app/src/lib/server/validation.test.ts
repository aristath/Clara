import { describe, it, expect } from 'vitest';
import { validateSettings } from './validation';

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

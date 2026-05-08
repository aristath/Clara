import { describe, it, expect } from 'vitest';
import { validateDeviceSettings, validateUserPreferences } from './settings-validation';
import { defaultWorkspace } from './workspace';

describe('validateDeviceSettings — postRunHook round-trip', () => {
	it('preserves postRunHook when present in input', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: 'http://localhost:8080/v1',
			llmApiKey: 'local',
			defaultModel: 'qwen',
			mcpServers: [],
			postRunHook: { taskId: 'post-run-retrospective' }
		});
		expect(result.postRunHook).toEqual({ taskId: 'post-run-retrospective' });
	});

	it('omits postRunHook when not present in input', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: []
		});
		expect(result.postRunHook).toBeUndefined();
	});

	it('throws when postRunHook is malformed', () => {
		expect(() =>
			validateDeviceSettings({
				llmBaseUrl: '',
				llmApiKey: '',
				defaultModel: '',
				mcpServers: [],
				postRunHook: { taskId: 123 }
			})
		).toThrow();
	});
});

describe('validateDeviceSettings — required fields', () => {
	it('throws when device settings are incomplete', () => {
		expect(() =>
			validateDeviceSettings({
				llmBaseUrl: '',
				llmApiKey: '',
				defaultModel: '',
			})
		).toThrow(/mcpServers/);
	});
});

describe('validateUserPreferences — workspace', () => {
	it('defaults to the active user workspace when empty', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '',
		});
		expect(result.workspace).toBe(defaultWorkspace());
	});

	it('preserves a configured workspace path', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '/data/custom-workspace',
		});
		expect(result.workspace).toBe('/data/custom-workspace');
	});

	it('falls back to the active user workspace for whitespace strings', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '   ',
		});
		expect(result.workspace).toBe(defaultWorkspace());
	});

	it('normalizes the old shared workspace default to the active user workspace', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '~/.assistant',
		});
		expect(result.workspace).toBe(defaultWorkspace());
	});

	it('throws when user preferences are incomplete', () => {
		expect(() =>
			validateUserPreferences({
				contextSize: 0,
			})
		).toThrow(/workspace/);
	});
});

describe('validateUserPreferences — memoryContext', () => {
	it('preserves memory context settings when present', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '',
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

describe('validateDeviceSettings — memoryStore', () => {
	it('preserves pgvector settings', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '', llmApiKey: '', defaultModel: '',
			mcpServers: [],
			memoryStore: {
				pgvector: {
					userId: ' assistant ',
					collectionName: ' memories ',
					vectorStoreConfig: { host: 'localhost', port: 6333 },
					embeddingModel: 'ibm-granite/granite-embedding-311m-multilingual-r2',
					embeddingBaseUrl: 'http://localhost:8080/v1',
					embeddingApiKey: 'embedding-key',
					embeddingDims: 768.8,
					duplicateThreshold: 1.4,
				},
			},
		});

		expect(result.memoryStore).toEqual({
			pgvector: {
				userId: 'assistant',
				collectionName: 'memories',
				vectorStoreConfig: { host: 'localhost', port: 6333 },
				embeddingModel: 'ibm-granite/granite-embedding-311m-multilingual-r2',
				embeddingBaseUrl: 'http://localhost:8080/v1',
				embeddingApiKey: 'embedding-key',
				embeddingDims: 768,
				duplicateThreshold: 1,
			},
		});
	});
});

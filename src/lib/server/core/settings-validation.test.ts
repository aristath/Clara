import { describe, it, expect } from 'vitest';
import { validateDeviceSettings, validateUserPreferences } from './settings-validation';
import { WORKSPACE_DIR } from './workspace';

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
	it('defaults to WORKSPACE_DIR when not provided', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '',
		});
		expect(result.workspace).toBe(WORKSPACE_DIR);
	});

	it('preserves a configured workspace path', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '/data/custom-workspace',
		});
		expect(result.workspace).toBe('/data/custom-workspace');
	});

	it('falls back to WORKSPACE_DIR for empty / whitespace strings', () => {
		const result = validateUserPreferences({
			contextSize: 0,
			workspace: '   ',
		});
		expect(result.workspace).toBe(WORKSPACE_DIR);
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
	it('preserves Mem0 settings', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '', llmApiKey: '', defaultModel: '',
			mcpServers: [],
			memoryStore: {
				mem0: {
					userId: ' assistant ',
					collectionName: ' memories ',
					vectorStoreProvider: 'qdrant',
					vectorStoreConfig: { host: 'localhost', port: 6333 },
					vectorDbPath: '~/mem0-vectors.db',
					historyDbPath: '~/mem0-history.db',
					disableHistory: true,
					infer: false,
					embeddingModel: 'ibm-granite/granite-embedding-311m-multilingual-r2',
					embeddingBaseUrl: 'http://localhost:8080/v1',
					embeddingApiKey: 'embedding-key',
					embeddingDims: 768.8,
					llmModel: 'local-model',
					llmBaseUrl: 'http://localhost:8080/v1',
					llmApiKey: 'local',
					duplicateThreshold: 1.4,
				},
			},
		});

		expect(result.memoryStore).toEqual({
			mem0: {
				userId: 'assistant',
				collectionName: 'memories',
				vectorStoreProvider: 'qdrant',
				vectorStoreConfig: { host: 'localhost', port: 6333 },
				vectorDbPath: '~/mem0-vectors.db',
				historyDbPath: '~/mem0-history.db',
				disableHistory: true,
				infer: false,
				embeddingModel: 'ibm-granite/granite-embedding-311m-multilingual-r2',
				embeddingBaseUrl: 'http://localhost:8080/v1',
				embeddingApiKey: 'embedding-key',
				embeddingDims: 768,
				llmModel: 'local-model',
				llmBaseUrl: 'http://localhost:8080/v1',
				llmApiKey: 'local',
				duplicateThreshold: 1,
			},
		});
	});
});

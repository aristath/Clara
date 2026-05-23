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

describe('validateDeviceSettings — activityHeartbeatMs', () => {
	it('preserves a configured heartbeat interval', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			activityHeartbeatMs: 1750,
			mcpServers: [],
		});

		expect(result.activityHeartbeatMs).toBe(1750);
	});

	it('defaults the heartbeat interval when omitted', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: [],
		});

		expect(result.activityHeartbeatMs).toBe(1500);
	});
});

describe('validateDeviceSettings — urlSummarizerBaseUrl', () => {
	it('preserves the configured URL summarizer service', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			urlSummarizerBaseUrl: ' http://192.168.1.22:8890/ ',
			mcpServers: [],
		});

		expect(result.urlSummarizerBaseUrl).toBe('http://192.168.1.22:8890/');
	});
});

describe('validateDeviceSettings — toolPermissions', () => {
	it('preserves Chat and Autonomy tool permission settings', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: [],
			toolPermissions: {
				profiles: {
					chat: { default: 'allow', tools: { run_shell: 'deny' } },
					autonomy: { default: 'allow', tools: { run_shell: 'deny', notify_user: 'deny' } },
				},
			},
		});

		expect(result.toolPermissions?.profiles.chat).toMatchObject({
			default: 'allow',
			tools: { run_shell: 'deny' },
		});
		expect(result.toolPermissions?.profiles.autonomy).toMatchObject({
			default: 'allow',
			tools: { run_shell: 'deny', notify_user: 'deny' },
		});
	});
});

describe('validateDeviceSettings — autonomy', () => {
	it('preserves editable autonomy scheduling settings', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: [],
			autonomy: {
				generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
				user: { enabled: true, intervalMs: 60000, minIdleMs: 0 },
			},
		});

		expect(result.autonomy).toEqual({
			generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
			user: { enabled: true, intervalMs: 60000, minIdleMs: 0 },
		});
	});
});

describe('validateDeviceSettings — toolIntentGuard', () => {
	it('preserves editable tool-intent guard settings', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: [],
			toolIntentGuard: {
				enabled: false,
				preTurnPhrases: ['check', 'deploy'],
				postTurnPhrases: ["I'll check"],
			},
		});

		expect(result.toolIntentGuard).toEqual({
			enabled: false,
			preTurnPhrases: ['check', 'deploy'],
			postTurnPhrases: ["I'll check"],
		});
	});
});

describe('validateDeviceSettings — workingMemoryContext', () => {
	it('preserves device-level working-memory context settings', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: [],
			workingMemoryContext: {
				pastDays: 3,
				futureDays: 8,
			},
		});

		expect(result.workingMemoryContext).toEqual({ pastDays: 3, futureDays: 8 });
	});

	it('clamps negative working-memory context windows to zero', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: [],
			workingMemoryContext: {
				pastDays: -3,
				futureDays: -8,
			},
		});

		expect(result.workingMemoryContext).toEqual({ pastDays: 0, futureDays: 0 });
	});

	it('ignores non-finite working-memory context windows', () => {
		const result = validateDeviceSettings({
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			mcpServers: [],
			workingMemoryContext: {
				pastDays: Number.NaN,
				futureDays: Number.POSITIVE_INFINITY,
			},
		});

		expect(result.workingMemoryContext).toEqual({});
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
					userId: ' user-1 ',
					collectionName: ' memories ',
					vectorStoreConfig: { host: 'localhost', port: 6333 },
					vectorStoreProvider: 'pgvector',
					embeddingModel: 'ibm-granite/granite-embedding-311m-multilingual-r2',
					embeddingBaseUrl: 'http://localhost:8080/v1',
					embeddingApiKey: 'embedding-key',
					embeddingDims: 768.8,
					disableHistory: true,
					infer: false,
					duplicateThreshold: 1.4,
				},
			},
		});

		expect(result.memoryStore).toEqual({
			mem0: {
				userId: 'user-1',
				collectionName: 'memories',
				vectorStoreConfig: { host: 'localhost', port: 6333 },
				vectorStoreProvider: 'pgvector',
				embeddingModel: 'ibm-granite/granite-embedding-311m-multilingual-r2',
				embeddingBaseUrl: 'http://localhost:8080/v1',
				embeddingApiKey: 'embedding-key',
				embeddingDims: 768,
				disableHistory: true,
				infer: false,
				duplicateThreshold: 1,
			},
		});
	});
});

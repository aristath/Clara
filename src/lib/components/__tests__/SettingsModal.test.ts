// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import SettingsModal from '../SettingsModal.svelte';
import type { Settings } from '$lib/types/settings';

describe('SettingsModal — postRunHook round-trip', () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('includes postRunHook in the saved body when present in initial settings', async () => {
		const initial: Settings = {
			llmBaseUrl: 'http://localhost:8080/v1',
			llmApiKey: 'local',
			defaultModel: 'qwen',
			contextSize: 0,
			workspace: '/tmp/ws',
			mcpServers: [],
			postRunHook: { taskId: 'post-run-retrospective' }
		};

		const onsave = vi.fn();
		const { getByText } = render(SettingsModal, {
			props: { open: true, models: ['qwen'], settings: initial, onsave }
		});

		await fireEvent.click(getByText('Save'));
		// Allow the async save handler to flush its fetch
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.postRunHook).toEqual({ taskId: 'post-run-retrospective' });
	});

	it('omits postRunHook from the body when not in initial settings', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: []
		};

		const onsave = vi.fn();
		const { getByText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.postRunHook).toBeUndefined();
	});

	it('saves tool permission profiles as device settings', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: [],
			toolPermissions: {
				profiles: {
					chat: { default: 'allow', tools: { run_shell: 'deny' } },
					generic_autonomy: { default: 'deny', tools: { avatar_set_expression: 'allow' } },
					user_autonomy: { default: 'deny', tools: { notify_user: 'allow' } },
				},
			},
		};

		const onsave = vi.fn();
		const { getByText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.toolPermissions.profiles.chat).toMatchObject({
			default: 'allow',
			tools: { run_shell: 'deny' },
		});
		expect(body.toolPermissions.profiles.generic_autonomy).toMatchObject({
			default: 'deny',
			tools: { avatar_set_expression: 'allow' },
		});
		expect(body.toolPermissions.profiles.user_autonomy).toMatchObject({
			default: 'deny',
			tools: { notify_user: 'allow' },
		});
	});

	it('saves autonomy settings as device settings', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: [],
			autonomy: {
				generic: { enabled: true, intervalMs: 1800000, minIdleMs: 600000 },
				user: { enabled: true, intervalMs: 300000, minIdleMs: 60000 },
			},
		};

		const onsave = vi.fn();
		const { getByText, getByLabelText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.input(getByLabelText('Generic interval (ms)'), { target: { value: '900000' } });
		await fireEvent.input(getByLabelText('User minimum idle time (ms)'), { target: { value: '0' } });
		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.autonomy).toEqual({
			generic: { enabled: true, intervalMs: 900000, minIdleMs: 600000 },
			user: { enabled: true, intervalMs: 300000, minIdleMs: 0 },
		});
	});

	it('saves editable tool-intent guard phrases as device settings', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: [],
			toolIntentGuard: {
				enabled: true,
				preTurnPhrases: ['check', 'deploy'],
				postTurnPhrases: ["I'll check"],
			},
		};

		const onsave = vi.fn();
		const { getByText, getByLabelText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.input(getByLabelText('User request trigger phrases'), {
			target: { value: 'verify\nremember' },
		});
		await fireEvent.input(getByLabelText('Assistant action-claim phrases'), {
			target: { value: "I saved\nI will remember" },
		});
		await fireEvent.click(getByLabelText('Enable deterministic tool-intent guard'));
		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.toolIntentGuard).toEqual({
			enabled: false,
			preTurnPhrases: ['verify', 'remember'],
			postTurnPhrases: ['I saved', 'I will remember'],
		});
	});

	it('saves activity heartbeat interval as a device setting', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			activityHeartbeatMs: 1750,
			contextSize: 0,
			workspace: '',
			mcpServers: [],
		};

		const onsave = vi.fn();
		const { getByText, getByLabelText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.input(getByLabelText('Activity heartbeat interval (ms)'), { target: { value: '2300' } });
		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.activityHeartbeatMs).toBe(2300);
	});

	it('saves memory context controls', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: [],
			memoryContext: {
				enabled: false,
				limit: 7,
				minScore: 0.6,
				maxChars: 2400,
				timeoutMs: 900,
			},
		};

		const onsave = vi.fn();
		const { getByText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/user-preferences');
		expect(settingsCall, 'expected a fetch to /api/settings/user-preferences').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.memoryContext).toEqual({
			enabled: false,
			limit: 7,
			minScore: 0.6,
			maxChars: 2400,
			timeoutMs: 900,
		});
	});

	it('saves working memory context controls as device settings', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: [],
			workingMemoryContext: {
				pastDays: 3,
				futureDays: 8,
			},
		};

		const onsave = vi.fn();
		const { getByText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.workingMemoryContext).toEqual({
			pastDays: 3,
			futureDays: 8,
		});
	});

	it('adds MCP servers through the dedicated section', async () => {
		const initial: Settings = {
			llmBaseUrl: '',
			llmApiKey: '',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: []
		};

		const onsave = vi.fn();
		const { getByText, getByPlaceholderText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave }
		});

		await fireEvent.click(getByText('Add server'));
		await fireEvent.input(getByPlaceholderText('filesystem'), { target: { value: 'search' } });
		await fireEvent.input(getByPlaceholderText('npx @modelcontextprotocol/server-filesystem'), { target: { value: 'npx' } });
		await fireEvent.input(getByPlaceholderText('/home/user/docs'), { target: { value: '-y mcp-search' } });
		await fireEvent.input(getByPlaceholderText('API_KEY=abc123'), { target: { value: 'TOKEN=secret\n=ignored' } });
		await fireEvent.click(getByText('Add'));
		await fireEvent.click(getByText('Save'));
		await Promise.resolve();
		await Promise.resolve();

		const settingsCall = fetchMock.mock.calls.find(([url]) => url === '/api/settings/device');
		expect(settingsCall, 'expected a fetch to /api/settings/device').toBeTruthy();
		const body = JSON.parse(settingsCall![1].body as string);
		expect(body.mcpServers).toEqual([{
			name: 'search',
			command: 'npx',
			args: ['-y', 'mcp-search'],
			env: { TOKEN: 'secret' },
		}]);
	});

	it('asks before cancel discards unsaved settings changes', async () => {
		const initial: Settings = {
			llmBaseUrl: 'http://localhost:8080/v1',
			llmApiKey: 'local',
			defaultModel: '',
			contextSize: 0,
			workspace: '',
			mcpServers: []
		};
		const confirmMock = vi.fn(() => false);
		vi.stubGlobal('confirm', confirmMock);

		const { getByText, getAllByPlaceholderText } = render(SettingsModal, {
			props: { open: true, models: [], settings: initial, onsave: vi.fn() }
		});

		await fireEvent.input(getAllByPlaceholderText('http://localhost:8080/v1')[0], {
			target: { value: 'http://localhost:9000/v1' },
		});
		await fireEvent.click(getByText('Cancel'));

		expect(confirmMock).toHaveBeenCalledWith('Discard unsaved settings changes?');
		expect(getByText('Settings')).toBeTruthy();
	});
});

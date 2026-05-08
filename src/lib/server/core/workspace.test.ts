import { describe, it, expect } from 'vitest';
import { homedir } from 'node:os';
import { ASSISTANT_DATA_DIR, defaultWorkspace, expandPath, expandPaths, expandSettings } from './workspace';
import type { Settings } from '$lib/types/settings';

const WS = '/tmp/ws';
const HOME = homedir();

describe('expandPath', () => {
	it('substitutes @/ globally', () => {
		expect(expandPath('@/raw/sentinel/index.md', WS)).toBe('/tmp/ws/raw/sentinel/index.md');
	});

	it('substitutes @/ in the middle of a string (e.g. shell command)', () => {
		expect(expandPath("find @/raw -name '*.md'", WS)).toBe(
			"find /tmp/ws/raw -name '*.md'",
		);
	});

	it('substitutes multiple occurrences', () => {
		expect(expandPath('cp @/raw/a.md @/wiki/a.md', WS)).toBe('cp /tmp/ws/raw/a.md /tmp/ws/wiki/a.md');
	});

	it('substitutes ~/ to the home directory', () => {
		expect(expandPath('~/Documents/foo')).toBe(`${HOME}/Documents/foo`);
	});

	it('leaves strings without @/ or ~/ untouched', () => {
		expect(expandPath('plain string', WS)).toBe('plain string');
		expect(expandPath('user@host:/path', WS)).toBe('user@host:/path');
	});

	it('handles both @/ and ~/ in the same string', () => {
		expect(expandPath('cp ~/notes.md @/raw/imported.md', WS)).toBe(
			`cp ${HOME}/notes.md /tmp/ws/raw/imported.md`,
		);
	});

	it('defaults to the active user workspace when no workspace passed', () => {
		expect(expandPath('@/foo')).toBe(`${defaultWorkspace()}/foo`);
	});

	it('returns empty string unchanged', () => {
		expect(expandPath('', WS)).toBe('');
	});
});

describe('expandPaths', () => {
	it('expands strings inside an object', () => {
		expect(expandPaths({ path: '@/raw/a.md', other: 7 }, WS)).toEqual({
			path: '/tmp/ws/raw/a.md',
			other: 7,
		});
	});

	it('expands strings inside arrays', () => {
		expect(expandPaths(['@/a', '~/b', 'plain'], WS)).toEqual([
			'/tmp/ws/a',
			`${HOME}/b`,
			'plain',
		]);
	});

	it('recurses into nested structures', () => {
		const input = { args: { path: '@/foo', meta: { cwd: '~/bar' } } };
		expect(expandPaths(input, WS)).toEqual({
			args: { path: '/tmp/ws/foo', meta: { cwd: `${HOME}/bar` } },
		});
	});

	it('preserves non-string scalars', () => {
		expect(expandPaths({ n: 1, b: true, x: null, u: undefined }, WS)).toEqual({
			n: 1,
			b: true,
			x: null,
			u: undefined,
		});
	});

	it('handles top-level string', () => {
		expect(expandPaths('@/foo', WS)).toBe('/tmp/ws/foo');
	});
});

describe('workspace roots', () => {
	it('keeps the shared app data root separate from the default user workspace', () => {
		expect(ASSISTANT_DATA_DIR).toBe(`${HOME}/.assistant`);
		expect(defaultWorkspace()).toBe(`${HOME}/.assistant/users/user-1`);
	});
});

describe('expandSettings', () => {
	const base: Settings = {
		llmBaseUrl: 'http://localhost:8080/v1',
		llmApiKey: 'local',
		defaultModel: 'qwen',
		contextSize: 0,
		mcpServers: [],
		workspace: defaultWorkspace(),
	};

	it('resolves ~/ in the workspace field', () => {
		const out = expandSettings({ ...base, workspace: '~/my-data' });
		expect(out.workspace).toBe(`${HOME}/my-data`);
	});

	it('expands @/ in mcpServers args using the resolved workspace', () => {
		const out = expandSettings({
			...base,
			workspace: '~/my-data',
			mcpServers: [{ name: 'fs', command: 'npx', args: ['-y', 'fs-mcp', '@/raw'] }],
		});
		expect(out.mcpServers[0].args).toEqual(['-y', 'fs-mcp', `${HOME}/my-data/raw`]);
	});

	it('expands ~/ in mcpServers env values', () => {
		const out = expandSettings({
			...base,
			mcpServers: [
				{
					name: 'toolbox',
					command: 'npx',
					args: [],
					env: { TOOLBOX_DB_PATH: '~/toolbox.db' },
				},
			],
		});
		expect(out.mcpServers[0].env?.TOOLBOX_DB_PATH).toBe(`${HOME}/toolbox.db`);
	});

	it('expands @/ in mcpServers command', () => {
		const out = expandSettings({
			...base,
			workspace: '/data/ws',
			mcpServers: [{ name: 'custom', command: '@/bin/run', args: [] }],
		});
		expect(out.mcpServers[0].command).toBe('/data/ws/bin/run');
	});

	it('passes through settings without any @/ or ~/ tokens unchanged', () => {
		const out = expandSettings(base);
		expect(out).toEqual(base);
	});

	it('does not mutate the input', () => {
		const input: Settings = {
			...base,
			workspace: '~/ws',
			mcpServers: [{ name: 'a', command: '~/bin/a', args: ['@/x'] }],
		};
		const snapshot = JSON.parse(JSON.stringify(input));
		expandSettings(input);
		expect(input).toEqual(snapshot);
	});

	it('falls back to the active user workspace when workspace is empty', () => {
		const out = expandSettings({ ...base, workspace: '' });
		expect(out.workspace).toBe(defaultWorkspace());
	});
});

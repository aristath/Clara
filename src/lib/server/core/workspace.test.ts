import { describe, it, expect } from 'vitest';
import { homedir } from 'node:os';
import { CLARA_DATA_DIR, defaultTaskCwd, defaultWorkspace, expandPath, expandPaths, expandSettings, resolveTaskCwd } from './workspace';
import type { Settings } from '$lib/types/settings';

const WS = '/tmp/ws';
const HOME = homedir();
const CLARA = `${HOME}/.clara`;

describe('expandPath', () => {
	it('substitutes @/ globally', () => {
		expect(expandPath('@/raw/sentinel/index.md', WS)).toBe(`${CLARA}/raw/sentinel/index.md`);
	});

	it('substitutes @/ in the middle of a string (e.g. shell command)', () => {
		expect(expandPath("find @/raw -name '*.md'", WS)).toBe(
			`find ${CLARA}/raw -name '*.md'`,
		);
	});

	it('substitutes multiple occurrences', () => {
		expect(expandPath('cp @/raw/a.md @/compiled/a.md', WS)).toBe(`cp ${CLARA}/raw/a.md ${CLARA}/compiled/a.md`);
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
			`cp ${HOME}/notes.md ${CLARA}/raw/imported.md`,
		);
	});

	it('defaults @/ to the Clara data root when no workspace passed', () => {
		expect(expandPath('@/foo')).toBe(`${CLARA}/foo`);
	});

	it('returns empty string unchanged', () => {
		expect(expandPath('', WS)).toBe('');
	});
});

describe('expandPaths', () => {
	it('expands strings inside an object', () => {
		expect(expandPaths({ path: '@/raw/a.md', other: 7 }, WS)).toEqual({
			path: `${CLARA}/raw/a.md`,
			other: 7,
		});
	});

	it('expands strings inside arrays', () => {
		expect(expandPaths(['@/a', '~/b', 'plain'], WS)).toEqual([
			`${CLARA}/a`,
			`${HOME}/b`,
			'plain',
		]);
	});

	it('recurses into nested structures', () => {
		const input = { args: { path: '@/foo', meta: { cwd: '~/bar' } } };
		expect(expandPaths(input, WS)).toEqual({
			args: { path: `${CLARA}/foo`, meta: { cwd: `${HOME}/bar` } },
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
		expect(expandPaths('@/foo', WS)).toBe(`${CLARA}/foo`);
	});
});

describe('Task_CWD path expansion', () => {
	it('expands TASK_CWD to the current task working directory', () => {
		expect(expandPath('cp TASK_CWD/latest.json TASK_CWD/.work/input.json', { taskId: 'rate-portfolio' })).toBe(
			`cp ${CLARA}/tasks/artifacts/rate-portfolio/latest.json ${CLARA}/tasks/artifacts/rate-portfolio/.work/input.json`,
		);
	});

	it('expands Task_CWD() to the current task working directory', () => {
		expect(expandPath('Task_CWD()/latest.json', { taskId: 'rate-portfolio' })).toBe(
			`${CLARA}/tasks/artifacts/rate-portfolio/latest.json`,
		);
	});

	it('expands Task_CWD("task-id") to a named task working directory', () => {
		expect(expandPath("cp Task_CWD('analyze-security')/AAPL.md Task_CWD()/input.md", {
			taskId: 'rate-portfolio',
		})).toBe(
			`cp ${CLARA}/tasks/artifacts/analyze-security/AAPL.md ${CLARA}/tasks/artifacts/rate-portfolio/input.md`,
		);
	});

	it('expands a named future task cwd without requiring the task to exist', () => {
		expect(expandPath('Task_CWD("build-shopping-list")/state.json')).toBe(
			`${CLARA}/tasks/artifacts/build-shopping-list/state.json`,
		);
	});

	it('uses the resolved current task cwd when provided', () => {
		expect(expandPath('Task_CWD()/latest.json', {
			taskId: 'rate-portfolio',
			taskCwd: '/tmp/rate-work',
		})).toBe('/tmp/rate-work/latest.json');
	});

	it('uses a task cwd resolver for named task directories', () => {
		expect(expandPath('Task_CWD("analyze-security")/AAPL.md', {
			taskId: 'rate-portfolio',
			taskCwd: '/tmp/rate-work',
			taskCwdResolver: (taskId) => `/tmp/tasks/${taskId}`,
		})).toBe('/tmp/tasks/analyze-security/AAPL.md');
	});

	it('requires a current task for Task_CWD() without an explicit id', () => {
		expect(() => expandPath('Task_CWD()/latest.json')).toThrow(/require a task execution context/);
		expect(() => expandPath('TASK_CWD/latest.json')).toThrow(/require a task execution context/);
	});

	it('rejects task ids that could escape the task root', () => {
		expect(() => defaultTaskCwd('../bad')).toThrow(/Task_CWD task id/);
	});

	it('rejects malformed Task_CWD calls instead of leaving them literal', () => {
		expect(() => expandPath('Task_CWD(other-task)/data.json', { taskId: 'daily-research' })).toThrow(/Malformed task cwd/);
		expect(() => expandPath('Task_CWD("other-task", "extra")/data.json', { taskId: 'daily-research' })).toThrow(/Malformed task cwd/);
		expect(() => expandPath('TASK_CWD()/data.json', { taskId: 'daily-research' })).toThrow(/Malformed task cwd/);
	});

	it('does not rewrite shell environment variables named TASK_CWD', () => {
		expect(expandPath('printf "%s %s" "$TASK_CWD" "${TASK_CWD}" && cp TASK_CWD/file .', { taskId: 'daily-research' })).toBe(
			`printf "%s %s" "$TASK_CWD" "\${TASK_CWD}" && cp ${CLARA}/tasks/artifacts/daily-research/file .`,
		);
	});

	it('resolves the task cwd fallback and task-id placeholder', () => {
		expect(defaultTaskCwd('daily-research')).toBe(`${CLARA}/tasks/artifacts/daily-research`);
		expect(resolveTaskCwd('daily-research', '@/tasks/artifacts/{{task-id}}')).toBe(`${CLARA}/tasks/artifacts/daily-research`);
	});
});

describe('workspace roots', () => {
	it('keeps the shared app data root separate from the default user workspace', () => {
		expect(CLARA_DATA_DIR).toBe(`${HOME}/.clara`);
		expect(defaultWorkspace()).toBe(`${HOME}/.clara/users/user-1`);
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

	it('expands @/ in mcpServers args using the Clara data root', () => {
		const out = expandSettings({
			...base,
			workspace: '~/my-data',
			mcpServers: [{ name: 'fs', command: 'npx', args: ['-y', 'fs-mcp', '@/raw'] }],
		});
		expect(out.mcpServers[0].args).toEqual(['-y', 'fs-mcp', `${CLARA}/raw`]);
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
		expect(out.mcpServers[0].command).toBe(`${CLARA}/bin/run`);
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

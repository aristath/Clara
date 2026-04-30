import { describe, it, expect } from 'vitest';
import { homedir } from 'node:os';
import { expandPath, expandPaths, WORKSPACE_DIR } from './workspace';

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

	it('defaults to WORKSPACE_DIR when no workspace passed', () => {
		expect(expandPath('@/foo')).toBe(`${WORKSPACE_DIR}/foo`);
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

describe('WORKSPACE_DIR', () => {
	it('points at ~/.assistant by default', () => {
		expect(WORKSPACE_DIR).toBe(`${HOME}/.assistant`);
	});
});

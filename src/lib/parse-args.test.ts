import { describe, it, expect } from 'vitest';
import { parseArgs } from './parse-args';

describe('parseArgs', () => {
	it('returns empty array for empty input', () => {
		expect(parseArgs('')).toEqual([]);
		expect(parseArgs('   ')).toEqual([]);
	});

	it('splits whitespace-separated tokens', () => {
		expect(parseArgs('--root /tmp')).toEqual(['--root', '/tmp']);
	});

	it('preserves a double-quoted token with spaces', () => {
		expect(parseArgs('--root "/path with spaces"')).toEqual(['--root', '/path with spaces']);
	});

	it('preserves a single-quoted token with spaces', () => {
		expect(parseArgs("--name 'foo bar'")).toEqual(['--name', 'foo bar']);
	});

	it('handles backslash-escaped quotes inside double quotes', () => {
		expect(parseArgs('a "b\\"c"')).toEqual(['a', 'b"c']);
	});

	it('handles mixed quoted and bare tokens', () => {
		expect(parseArgs('cmd --foo "spaced value" --bar=baz')).toEqual([
			'cmd',
			'--foo',
			'spaced value',
			'--bar=baz',
		]);
	});

	it('treats single quotes as literal (no escape processing)', () => {
		expect(parseArgs("'a\\b'")).toEqual(['a\\b']);
	});

	it('compresses consecutive whitespace', () => {
		expect(parseArgs('a  b   c')).toEqual(['a', 'b', 'c']);
	});
});

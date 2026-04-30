import { describe, it, expect } from 'vitest';
import { parseFrontmatter } from './frontmatter';

const fm = (front: string, body = '') => `---\n${front}\n---\n${body}`;

describe('parseFrontmatter', () => {
	it('returns empty meta and full body when no frontmatter', () => {
		const out = parseFrontmatter('hello');
		expect(out.meta).toEqual({});
		expect(out.body).toBe('hello');
	});

	it('parses simple key: value pairs as strings', () => {
		const { meta } = parseFrontmatter(fm('name: alice\ndescription: a person'));
		expect(meta.name).toBe('alice');
		expect(meta.description).toBe('a person');
	});

	it('coerces strict numeric literals to numbers', () => {
		const { meta } = parseFrontmatter(fm('temperature: 0.7\nmax: 10'));
		expect(meta.temperature).toBe(0.7);
		expect(meta.max).toBe(10);
	});

	it('does NOT coerce strings that just happen to start with a number', () => {
		const { meta } = parseFrontmatter(fm('description: 5 stars'));
		expect(meta.description).toBe('5 stars');
	});

	it('preserves quoted strings even if they look numeric', () => {
		const { meta } = parseFrontmatter(fm('id: "5"\nname: \'42\''));
		expect(meta.id).toBe('5');
		expect(meta.name).toBe('42');
	});

	it('coerces booleans', () => {
		const { meta } = parseFrontmatter(fm('enabled: true\ndisabled: false'));
		expect(meta.enabled).toBe(true);
		expect(meta.disabled).toBe(false);
	});

	it('parses indented list items into an array', () => {
		const { meta } = parseFrontmatter(fm('skills:\n  - a\n  - b'));
		expect(meta.skills).toEqual(['a', 'b']);
	});

	it('handles CRLF line endings', () => {
		const { meta, body } = parseFrontmatter('---\r\nname: x\r\n---\r\nhello');
		expect(meta.name).toBe('x');
		expect(body).toBe('hello');
	});

	it('handles closing --- without trailing newline (EOF)', () => {
		const { meta, body } = parseFrontmatter('---\nname: x\n---');
		expect(meta.name).toBe('x');
		expect(body).toBe('');
	});
});

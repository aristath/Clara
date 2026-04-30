import { describe, it, expect } from 'vitest';
import { toSlug, uniqueSlug } from './workflows';

describe('toSlug', () => {
	it('lowercases and replaces non-alphanumeric runs with -', () => {
		expect(toSlug('Hello World')).toBe('hello-world');
		expect(toSlug('  Foo!  Bar  ')).toBe('foo-bar');
	});

	it('falls back to "workflow" for empty / non-alphanumeric input', () => {
		expect(toSlug('')).toBe('workflow');
		expect(toSlug('!!!')).toBe('workflow');
	});

	it('trims leading and trailing dashes', () => {
		expect(toSlug('-foo-')).toBe('foo');
	});
});

describe('uniqueSlug', () => {
	it('returns the base slug when no collision', () => {
		expect(uniqueSlug('My Workflow', [])).toBe('my-workflow');
	});

	it('appends -2, -3, ... when colliding', () => {
		expect(uniqueSlug('My Workflow', ['my-workflow'])).toBe('my-workflow-2');
		expect(
			uniqueSlug('My Workflow', ['my-workflow', 'my-workflow-2', 'my-workflow-3']),
		).toBe('my-workflow-4');
	});

	it('handles the "workflow" fallback collision', () => {
		expect(uniqueSlug('!!!', ['workflow'])).toBe('workflow-2');
	});

	it('does not modify the input collection', () => {
		const ids = ['my-workflow'];
		uniqueSlug('My Workflow', ids);
		expect(ids).toEqual(['my-workflow']);
	});
});

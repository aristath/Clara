import { describe, it, expect } from 'vitest';
import { extractJsonBlock } from './extract-json';

describe('extractJsonBlock — clean inputs pass through', () => {
	it('returns a flat array unchanged', () => {
		expect(extractJsonBlock('[1, 2, 3]')).toBe('[1, 2, 3]');
	});

	it('returns a flat object unchanged', () => {
		expect(extractJsonBlock('{"a": 1}')).toBe('{"a": 1}');
	});

	it('returns nested structures unchanged', () => {
		const s = '[{"a": [1, 2]}, {"b": {"c": 3}}]';
		expect(extractJsonBlock(s)).toBe(s);
	});

	it('trims leading and trailing whitespace from clean input', () => {
		expect(extractJsonBlock('  [1, 2]  \n')).toBe('[1, 2]');
	});
});

describe('extractJsonBlock — strips prose', () => {
	it('returns the array when the LLM prefixes commentary', () => {
		const raw =
			"Now I have enough information. Let me compile the JSON array:\n\n" +
			'[{"url": "https://x.com", "title": "T", "why": "W"}]';
		expect(extractJsonBlock(raw)).toBe(
			'[{"url": "https://x.com", "title": "T", "why": "W"}]',
		);
	});

	it('returns the object when the LLM prefixes commentary', () => {
		const raw = 'Here you go:\n{"a": 1, "b": 2}';
		expect(extractJsonBlock(raw)).toBe('{"a": 1, "b": 2}');
	});

	it('strips trailing commentary after the array', () => {
		const raw = '[1, 2, 3]\n\nLet me know if that works!';
		expect(extractJsonBlock(raw)).toBe('[1, 2, 3]');
	});

	it('strips both leading and trailing commentary', () => {
		const raw = 'Sure thing:\n[42]\nHope that helps.';
		expect(extractJsonBlock(raw)).toBe('[42]');
	});

	it('strips markdown fences around JSON', () => {
		const raw = '```json\n[1, 2, 3]\n```';
		expect(extractJsonBlock(raw)).toBe('[1, 2, 3]');
	});
});

describe('extractJsonBlock — bracket-aware', () => {
	it('does not terminate at brackets inside string literals', () => {
		const raw = '["foo]bar", "baz"]';
		expect(extractJsonBlock(raw)).toBe('["foo]bar", "baz"]');
	});

	it('handles escaped quotes inside strings', () => {
		const raw = '["foo\\"bar", "baz"]';
		expect(extractJsonBlock(raw)).toBe('["foo\\"bar", "baz"]');
	});

	it('ignores opposite-type brackets inside the outer container', () => {
		const raw = '[{"key": "value"}]';
		expect(extractJsonBlock(raw)).toBe('[{"key": "value"}]');
	});

	it('handles deeply nested same-type brackets', () => {
		const raw = '[[1, [2, 3]], [4]]';
		expect(extractJsonBlock(raw)).toBe('[[1, [2, 3]], [4]]');
	});

	it('returns the FIRST balanced block when multiple appear', () => {
		const raw = '[1, 2] then [3, 4]';
		expect(extractJsonBlock(raw)).toBe('[1, 2]');
	});
});

describe('extractJsonBlock — degenerate inputs', () => {
	it('returns input unchanged when there is no JSON-like opener', () => {
		expect(extractJsonBlock('plain prose, no brackets')).toBe('plain prose, no brackets');
	});

	it('returns from the first opener onward when unbalanced', () => {
		expect(extractJsonBlock('prose [1, 2, 3 unclosed')).toBe('[1, 2, 3 unclosed');
	});

	it('handles empty array', () => {
		expect(extractJsonBlock('[]')).toBe('[]');
	});

	it('handles empty object', () => {
		expect(extractJsonBlock('{}')).toBe('{}');
	});

	it('returns "" for whitespace-only input', () => {
		expect(extractJsonBlock('   \n   ')).toBe('');
	});
});

describe('extractJsonBlock — the smoking-gun case from the run logs', () => {
	// What jsonrepair turned the LLM's "prose + JSON" output into. Without
	// extraction, we'd hand this to jsonrepair as-is and downstream loops
	// would iterate over [prose, articles, "", ""] — which is what blew up
	// the run.
	const llmOutput =
		'Now I have enough information. Let me compile the JSON array with the best articles:\n\n' +
		'[\n' +
		'  {"url": "https://greece-and-the-euro.com/...", "title": "T1", "why": "W1"},\n' +
		'  {"url": "https://msci.com/...", "title": "T2", "why": "W2"}\n' +
		']';

	it('extracts only the article array, not the wrapping prose', () => {
		const out = extractJsonBlock(llmOutput);
		const parsed = JSON.parse(out);
		expect(Array.isArray(parsed)).toBe(true);
		expect(parsed).toHaveLength(2);
		expect(parsed[0].url).toBe('https://greece-and-the-euro.com/...');
		expect(parsed[1].title).toBe('T2');
	});
});

import { describe, it, expect } from 'vitest';
import { formatLoopSummary } from './execution-engine';

describe('formatLoopSummary', () => {
	it('singularizes for 1 iteration', () => {
		expect(formatLoopSummary(1)).toBe('Completed 1 iteration');
	});

	it('pluralizes for 0', () => {
		expect(formatLoopSummary(0)).toBe('Completed 0 iterations');
	});

	it('pluralizes for many', () => {
		expect(formatLoopSummary(17)).toBe('Completed 17 iterations');
	});

	it('output stays small even for very large counts', () => {
		const s = formatLoopSummary(1_000_000);
		expect(s.length).toBeLessThan(40);
	});

	it('includes bounded per-iteration output summaries', () => {
		const s = formatLoopSummary(2, ['first result', 'second\nresult']);
		expect(s).toContain('Completed 2 iterations:');
		expect(s).toContain('- 0: first result');
		expect(s).toContain('- 1: second result');
	});

	it('clips long iteration outputs', () => {
		const s = formatLoopSummary(1, ['x'.repeat(1000)]);
		expect(s.length).toBeLessThan(320);
		expect(s).toContain('...');
	});
});

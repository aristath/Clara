import { describe, it, expect } from 'vitest';
import type { FlowStep } from '$lib/types/workflow';
import { buildRows } from './workflow-layout';

const prompt = (id: string): FlowStep => ({
	type: 'prompt',
	id,
	label: id,
	config: { prompt: '' },
});

describe('buildRows', () => {
	it('top-level steps have empty prefix', () => {
		const rows = buildRows([prompt('a'), prompt('b'), prompt('c')]);
		expect(rows).toHaveLength(3);
		expect(rows.every((r) => r.prefix === '')).toBe(true);
		expect(rows.map((r) => r.kind === 'step' ? r.step.id : '')).toEqual(['a', 'b', 'c']);
	});

	it('loop body indents one level with tree connectors', () => {
		const rows = buildRows([
			{
				type: 'loop',
				id: 'lp',
				label: 'L',
				config: { stepId: 'src', parseAs: 'json-array' },
				body: [prompt('x'), prompt('y')],
			},
		]);
		// lp at depth 0, x and y at depth 1
		expect(rows[0]).toMatchObject({ depth: 0, prefix: '' });
		expect(rows[1]).toMatchObject({ depth: 1, prefix: '├─ ' });
		expect(rows[2]).toMatchObject({ depth: 1, prefix: '└─ ' });
	});

	it('condition emits YES/NO branch labels and indents children to depth+2', () => {
		const rows = buildRows([
			{
				type: 'condition',
				id: 'c',
				label: 'C',
				config: { question: 'q' },
				yes: [prompt('a')],
				no: [prompt('b')],
			},
		]);
		// rows: c, YES, a, NO, b
		expect(rows.map((r) => (r.kind === 'step' ? r.step.id : r.label))).toEqual([
			'c', 'YES', 'a', 'NO', 'b',
		]);
		// YES is non-last (NO follows), NO is always last
		expect(rows[1].prefix).toBe('├─ ');
		expect(rows[3].prefix).toBe('└─ ');
		// children inside YES at depth 2 with `│` from non-last YES ancestor
		expect(rows[2].prefix).toBe('│   └─ ');
		// children inside NO at depth 2 — NO is last, so its column shows spaces
		expect(rows[4].prefix).toBe('    └─ ');
	});

	it('nested loops compose connector chars correctly', () => {
		const rows = buildRows([
			{
				type: 'loop',
				id: 'outer',
				label: 'O',
				config: { stepId: 'src', parseAs: 'json-array' },
				body: [
					{
						type: 'loop',
						id: 'inner',
						label: 'I',
						config: { stepId: 'src2', parseAs: 'json-array' },
						body: [prompt('leaf')],
					},
					prompt('after'),
				],
			},
		]);
		// outer (0), inner (1, not last under outer), leaf (2, only child),
		// after (1, last under outer)
		const ids = rows.map((r) => (r.kind === 'step' ? r.step.id : ''));
		expect(ids).toEqual(['outer', 'inner', 'leaf', 'after']);
		expect(rows[0].prefix).toBe('');
		expect(rows[1].prefix).toBe('├─ ');
		expect(rows[2].prefix).toBe('│   └─ ');
		expect(rows[3].prefix).toBe('└─ ');
	});

	it('handles empty branches', () => {
		const rows = buildRows([
			{
				type: 'condition',
				id: 'c',
				label: 'C',
				config: { question: 'q' },
				yes: [],
				no: [],
			},
		]);
		// c, YES (empty), NO (empty) — labels still shown
		expect(rows.map((r) => (r.kind === 'step' ? r.step.id : r.label))).toEqual([
			'c', 'YES', 'NO',
		]);
		// YES is never last because the NO label row always follows
		expect(rows[1].prefix).toBe('├─ ');
		expect(rows[2].prefix).toBe('└─ ');
	});

	it('YES connector is ├─ even when NO body is empty', () => {
		// Bug from the original buildRows: empty NO body made YES register as
		// "last child of condition" → both YES and NO got `└─`.
		const rows = buildRows([
			{
				type: 'condition',
				id: 'c',
				label: 'C',
				config: { question: 'q' },
				yes: [prompt('a')],
				no: [],
			},
		]);
		expect(rows[1].prefix).toBe('├─ ');     // YES
		// 'a' inside YES sees the YES ancestor as non-last → trunk continues
		expect(rows[2].prefix).toBe('│   └─ ');
		expect(rows[3].prefix).toBe('└─ ');     // NO
	});
});

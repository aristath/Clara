import { describe, it, expect } from 'vitest';
import { repairJson } from './execution-engine';

describe('repairJson', () => {
	it('returns valid JSON unchanged in shape', () => {
		expect(JSON.parse(repairJson('{"a":1}'))).toEqual({ a: 1 });
	});

	it('repairs trailing commas and unquoted keys', () => {
		expect(JSON.parse(repairJson('{a: 1,}'))).toEqual({ a: 1 });
	});

	it('strips <think> blocks before repair', () => {
		const out = repairJson('<think>plan...</think>{"x":2}');
		expect(JSON.parse(out)).toEqual({ x: 2 });
	});

	it('throws "Step produced no output" for empty input', () => {
		expect(() => repairJson('')).toThrow(/Step produced no output/);
		expect(() => repairJson('   ')).toThrow(/Step produced no output/);
	});

	it('throws "Step produced no output" when only think content is present', () => {
		expect(() => repairJson('<think>just thoughts</think>')).toThrow(
			/Step produced no output/,
		);
	});

	it('throws "Step produced no output" for an unterminated think block', () => {
		expect(() => repairJson('<think>just thoughts')).toThrow(/Step produced no output/);
	});
});

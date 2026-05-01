import { describe, it, expect, beforeEach } from 'vitest';
import { startRun, emitToRun, finishRun, getRun } from './run-registry';

describe('run-registry', () => {
	beforeEach(() => {
		// Each test uses a fresh id so the in-memory map doesn't leak state
	});

	it('emitToRun appends non-token events and notifies listeners', () => {
		const entry = startRun('r1');
		const seen: string[] = [];
		entry.listeners.add((line) => seen.push(line));
		emitToRun('r1', { type: 'node:start', id: 'a' });
		expect(entry.events.length).toBe(1);
		expect(seen.length).toBe(1);
	});

	it('does not store node:token events but still streams them to listeners', () => {
		const entry = startRun('r2');
		const seen: string[] = [];
		entry.listeners.add((line) => seen.push(line));
		emitToRun('r2', { type: 'node:token', id: 'a', text: 'hello' });
		expect(entry.events.length).toBe(0);
		expect(entry.tokenBuffers.get('a')).toBe('hello');
		expect(seen.length).toBe(1);
	});

	it('clears buffered token output when a step completes', () => {
		const entry = startRun('r-token-clear');
		emitToRun('r-token-clear', { type: 'node:token', id: 'a', text: 'hello' });
		emitToRun('r-token-clear', { type: 'node:complete', id: 'a', label: 'A', output: 'done' });
		expect(entry.tokenBuffers.has('a')).toBe(false);
	});

	it('caps events at 1000, FIFO-evicting older ones and counting drops', () => {
		const entry = startRun('r3');
		for (let i = 0; i < 1100; i++) {
			emitToRun('r3', { type: 'node:start', id: `step-${i}` });
		}
		expect(entry.events.length).toBe(1000);
		expect(entry.dropped).toBe(100);
		// First retained event should be step-100, last step-1099
		expect(entry.events[0]).toContain('step-100');
		expect(entry.events[entry.events.length - 1]).toContain('step-1099');
	});

	it('finishRun marks status and schedules deletion', () => {
		startRun('r4');
		finishRun('r4', 'done');
		expect(getRun('r4')?.status).toBe('done');
	});
});

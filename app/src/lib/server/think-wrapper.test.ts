import { describe, it, expect } from 'vitest';
import { ThinkTagWrapper } from './think-wrapper';

describe('ThinkTagWrapper', () => {
	it('wraps a reasoning-only stream', () => {
		const w = new ThinkTagWrapper();
		const out = w.push('reasoning', 'thinking…') + w.finalize();
		expect(out).toBe('<think>thinking…</think>');
	});

	it('passes through a content-only stream untouched', () => {
		const w = new ThinkTagWrapper();
		const out = w.push('content', 'hello world') + w.finalize();
		expect(out).toBe('hello world');
	});

	it('closes <think> exactly once on transition to content', () => {
		const w = new ThinkTagWrapper();
		const a = w.push('reasoning', 'pondering');
		const b = w.push('content', 'answer');
		expect(a + b).toBe('<think>pondering</think>answer');
		expect(w.finalize()).toBe('');
	});

	it('reopens <think> when reasoning resumes after content', () => {
		const w = new ThinkTagWrapper();
		let s = '';
		s += w.push('reasoning', 'r1');
		s += w.push('content', 'c1');
		s += w.push('reasoning', 'r2');
		s += w.push('content', 'c2');
		s += w.finalize();
		expect(s).toBe('<think>r1</think>c1<think>r2</think>c2');
	});

	it('handles consecutive same-kind chunks without re-wrapping', () => {
		const w = new ThinkTagWrapper();
		let s = '';
		s += w.push('reasoning', 'r1 ');
		s += w.push('reasoning', 'r2 ');
		s += w.push('content', 'c1 ');
		s += w.push('content', 'c2');
		s += w.finalize();
		expect(s).toBe('<think>r1 r2 </think>c1 c2');
	});

	it('finalize closes a dangling <think>', () => {
		const w = new ThinkTagWrapper();
		const a = w.push('reasoning', 'unfinished');
		expect(a + w.finalize()).toBe('<think>unfinished</think>');
	});

	it('treats empty chunks as no-ops without state changes', () => {
		const w = new ThinkTagWrapper();
		expect(w.push('reasoning', '')).toBe('');
		expect(w.push('content', '')).toBe('');
		expect(w.finalize()).toBe('');
	});

	it('content-then-reasoning does not emit a stray closing tag', () => {
		const w = new ThinkTagWrapper();
		let s = '';
		s += w.push('content', 'c1');
		s += w.push('reasoning', 'r1');
		s += w.finalize();
		expect(s).toBe('c1<think>r1</think>');
	});
});

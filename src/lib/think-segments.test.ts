import { describe, it, expect } from 'vitest';
import { parseSegments } from './think-segments';

describe('parseSegments', () => {
	it('text-only content returns a single text segment', () => {
		expect(parseSegments('hello world')).toEqual([{ type: 'text', text: 'hello world' }]);
	});

	it('think-only content returns a single think segment', () => {
		expect(parseSegments('<think>pondering</think>')).toEqual([
			{ type: 'think', text: 'pondering' },
		]);
	});

	it('mixed text and think segments', () => {
		expect(parseSegments('a<think>b</think>c')).toEqual([
			{ type: 'text', text: 'a' },
			{ type: 'think', text: 'b' },
			{ type: 'text', text: 'c' },
		]);
	});

	it('parses legacy tool markers as tool segments', () => {
		expect(parseSegments('a\n[calling tools: read_file]\nb')).toEqual([
			{ type: 'text', text: 'a\n' },
			{ type: 'tool', text: 'Tool call: `read_file`' },
			{ type: 'text', text: '\nb' },
		]);
	});

	it('parses detailed tool traces as tool segments', () => {
		const trace = '<!-- clara-tool-trace:start -->\nTool call: `run_shell`\n\n```json\n{"cmd":"date"}\n```\n<!-- clara-tool-trace:end -->';

		expect(parseSegments(`a${trace}b`)).toEqual([
			{ type: 'text', text: 'a' },
			{ type: 'tool', text: trace },
			{ type: 'text', text: 'b' },
		]);
	});

	it('an unclosed <think> is preserved as a trailing think segment', () => {
		expect(parseSegments('intro<think>still streaming')).toEqual([
			{ type: 'text', text: 'intro' },
			{ type: 'think', text: 'still streaming' },
		]);
	});

	it('empty string returns an empty array', () => {
		expect(parseSegments('')).toEqual([]);
	});
});

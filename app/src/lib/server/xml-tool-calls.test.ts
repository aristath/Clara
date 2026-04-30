import { describe, it, expect } from 'vitest';
import { extractXmlToolCalls, stripXmlToolCalls } from './xml-tool-calls';

describe('extractXmlToolCalls', () => {
	it('parses a single XML tool call', () => {
		const calls = extractXmlToolCalls(
			'<tool_call><function=read_file>{"path":"/tmp/x"}</function></tool_call>',
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].name).toBe('read_file');
		expect(calls[0].arguments).toBe('{"path":"/tmp/x"}');
	});

	it('parses multiple XML tool calls', () => {
		const calls = extractXmlToolCalls(
			'<tool_call><function=a>{"x":1}</function></tool_call> noise ' +
				'<tool_call><function=b>{"y":2}</function></tool_call>',
		);
		expect(calls).toHaveLength(2);
		expect(calls.map((c) => c.name)).toEqual(['a', 'b']);
	});

	it('tolerates the missing </function> closer', () => {
		const calls = extractXmlToolCalls(
			'<tool_call><function=web_url_read>{"url":"https://x"}</tool_call>',
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].name).toBe('web_url_read');
		expect(calls[0].arguments).toBe('{"url":"https://x"}');
	});

	it('returns no calls for plain text', () => {
		expect(extractXmlToolCalls('Hello, world')).toHaveLength(0);
	});

	it('assigns unique ids to consecutive calls', () => {
		const calls = extractXmlToolCalls(
			'<tool_call><function=a>{}</function></tool_call>' +
				'<tool_call><function=a>{}</function></tool_call>',
		);
		expect(calls[0].id).not.toBe(calls[1].id);
	});

	it('hyphenated names are recovered', () => {
		const calls = extractXmlToolCalls('<tool_call><function=run-foo>{}</function></tool_call>');
		expect(calls[0].name).toBe('run-foo');
	});
});

describe('stripXmlToolCalls', () => {
	it('removes the markup, preserving prose', () => {
		expect(
			stripXmlToolCalls(
				'Here you go: <tool_call><function=a>{}</function></tool_call> done.',
			),
		).toBe('Here you go:  done.');
	});

	it('returns "" for content that is only the markup', () => {
		expect(stripXmlToolCalls('<tool_call><function=a>{}</function></tool_call>')).toBe('');
	});
});

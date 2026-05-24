import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeExecutionTarget, type ExecutionTarget } from './execution-engine';
import type { Settings } from '$lib/types/settings';

const settings: Settings = {
	llmBaseUrl: 'http://localhost:8080/v1',
	llmApiKey: 'local',
	defaultModel: 'test-model',
	contextSize: 0,
	workspace: '~/.clara',
	mcpServers: [],
};

describe('execution engine — step types', () => {
	it('normalizes JSON output from shell steps', async () => {
		const target: ExecutionTarget = {
			id: 'shell-json-output-test',
			name: 'Shell JSON Output Test',
			steps: [
				{
					type: 'shell',
					id: 'read',
					label: 'Read',
					config: { command: 'printf "%s" "{a: 1,}"', outputType: 'json' },
				},
			],
		};

		const events = [];
		for await (const event of executeExecutionTarget(
			target,
			settings,
			undefined,
			undefined,
			undefined,
			'balanced',
		)) events.push(event);

		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:complete',
			id: 'read',
			output: '{"a":1}',
		}));
	});

	it('does not path-expand substituted shell output data', async () => {
		const target: ExecutionTarget = {
			id: 'shell-data-path-test',
			name: 'Shell Data Path Test',
			steps: [
				{
					type: 'shell',
					id: 'data',
					label: 'Data',
					config: { command: 'printf "%s" "@""/literal-data"' },
				},
				{
					type: 'shell',
					id: 'echo',
					label: 'Echo',
					config: { command: 'printf "%s" "{{data.output}}"' },
				},
			],
		};

		const events = [];
		for await (const event of executeExecutionTarget(target, settings)) events.push(event);

		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:complete',
			id: 'echo',
			output: '@/literal-data',
		}));
	});

	it('exposes the shared assistant data directory to shell steps', async () => {
		const target: ExecutionTarget = {
			id: 'shell-env-test',
			name: 'Shell Env Test',
			steps: [
				{
					type: 'shell',
					id: 'env',
					label: 'Env',
					config: { command: 'printf "%s" "$CLARA_DATA_DIR"' },
				},
			],
		};

		const events = [];
		for await (const event of executeExecutionTarget(target, settings)) events.push(event);

		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:complete',
			id: 'env',
			output: `${homedir()}/.clara`,
		}));
	});

	it('runs deterministic tool steps without an LLM turn', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-tool-step-'));
		try {
			writeFileSync(join(workspace, 'sample.txt'), 'hello from tool step', 'utf-8');
			const target: ExecutionTarget = {
				id: 'tool-step-test',
				name: 'Tool Step Test',
				steps: [
					{
						type: 'tool',
						id: 'read',
						label: 'Read',
						config: {
							tool: 'read_file',
							args: { path: '{{source.output}}' },
						},
					},
				],
			};

			const events = [];
			for await (const event of executeExecutionTarget(
				target,
				{ ...settings, workspace },
				undefined,
				undefined,
				{ source: '@/sample.txt' },
			)) events.push(event);

			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'read',
				output: 'hello from tool step',
			}));
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('emits a step error when a whole step exceeds its timeout', async () => {
		const target: ExecutionTarget = {
			id: 'timeout-test',
			name: 'Timeout Test',
			steps: [
				{
					type: 'shell',
					id: 'slow',
					label: 'Slow Step',
					timeout: 1,
					config: { command: 'sleep 2 && echo late', timeout: 5 },
				},
				{
					type: 'shell',
					id: 'after',
					label: 'After Step',
					config: { command: 'echo should-not-run' },
				},
			],
		};

		const events = [];
		for await (const event of executeExecutionTarget(target, settings)) events.push(event);

		expect(events).toContainEqual({
			type: 'node:error',
			id: 'slow',
			label: 'Slow Step',
			error: 'Step timed out after 1s',
		});
		expect(events.some((event) => event.type === 'node:start' && event.id === 'after')).toBe(false);
		expect(events.at(-1)).toEqual({ type: 'done' });
	});

	it('emits a step error when a shell command exits non-zero', async () => {
		const target: ExecutionTarget = {
			id: 'shell-exit-test',
			name: 'Shell Exit Test',
			steps: [
				{
					type: 'shell',
					id: 'fail',
					label: 'Failing Shell Step',
					config: { command: 'printf "before\\n"; printf "bad\\n" 1>&2; exit 7' },
				},
				{
					type: 'shell',
					id: 'after',
					label: 'After Step',
					config: { command: 'echo should-not-run' },
				},
			],
		};

		const events = [];
		for await (const event of executeExecutionTarget(target, settings)) events.push(event);

		expect(events).toContainEqual({
			type: 'node:error',
			id: 'fail',
			label: 'Failing Shell Step',
			error: 'Shell command exited with code 7',
		});
		expect(events).toContainEqual({
			type: 'node:token',
			id: 'fail',
			text: expect.stringContaining('[exit 7]'),
		});
		expect(events.some((event) => event.type === 'node:start' && event.id === 'after')).toBe(false);
		expect(events.some((event) => event.type === 'node:complete' && event.id === 'fail')).toBe(false);
		expect(events.at(-1)).toEqual({ type: 'done' });
	});
});

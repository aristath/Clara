import { describe, expect, it } from 'vitest';
import { executeExecutionTarget, type ExecutionTarget } from './execution-engine';
import type { Settings } from '$lib/types/settings';

const settings: Settings = {
	llmBaseUrl: 'http://localhost:8080/v1',
	llmApiKey: 'local',
	defaultModel: 'test-model',
	contextSize: 0,
	workspace: '~/.assistant',
	mcpServers: [],
};

describe('execution target step timeout', () => {
	it('includes loopPath on events emitted inside loop iterations', async () => {
		const target: ExecutionTarget = {
			id: 'loop-scope-test',
			name: 'Loop Scope Test',
			steps: [
				{
					type: 'shell',
					id: 'items',
					label: 'Items',
					config: { command: 'printf "one\\ntwo\\n"' },
				},
				{
					type: 'loop',
					id: 'each',
					label: 'Each',
					config: { stepId: 'items', parseAs: 'lines' },
					body: [
						{
							type: 'shell',
							id: 'echo',
							label: 'Echo',
							config: { command: 'echo {{item}}' },
						},
					],
				},
			],
		};

		const events = [];
		for await (const event of executeExecutionTarget(target, settings)) events.push(event);

		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:start',
			id: 'echo',
			loopPath: 'each[0]',
		}));
		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:start',
			id: 'echo',
			loopPath: 'each[1]',
		}));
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

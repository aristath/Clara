import { describe, expect, it } from 'vitest';
import { executeWorkflow } from './executor';
import type { Settings } from './settings';
import type { Workflow } from '$lib/types/workflow';

const settings: Settings = {
	llmBaseUrl: 'http://localhost:8080/v1',
	llmApiKey: 'local',
	defaultModel: 'test-model',
	contextSize: 0,
	workspace: '~/.assistant',
	mcpServers: [],
};

describe('executeWorkflow step timeout', () => {
	it('emits a step error when a whole step exceeds its timeout', async () => {
		const workflow: Workflow = {
			id: 'timeout-test',
			name: 'Timeout Test',
			enabled: false,
			schedule: null,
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
		for await (const event of executeWorkflow(workflow, settings)) events.push(event);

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
		const workflow: Workflow = {
			id: 'shell-exit-test',
			name: 'Shell Exit Test',
			enabled: false,
			schedule: null,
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
		for await (const event of executeWorkflow(workflow, settings)) events.push(event);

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

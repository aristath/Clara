import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

describe('execution engine — resume', () => {
	it('skips a completed step during resume and reuses its output downstream', async () => {
		const target: ExecutionTarget = {
			id: 'resume-test',
			name: 'Resume Test',
			steps: [
				{
					type: 'shell',
					id: 'fetch',
					label: 'Fetch',
					config: { command: 'exit 99' },
				},
				{
					type: 'shell',
					id: 'read',
					label: 'Read',
					config: { command: 'printf "%s" "{{fetch.output}} + resumed"' },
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
			{ completedOutputs: new Map([['fetch', 'cached result']]) },
		)) events.push(event);

		expect(events.some((event) => event.type === 'node:start' && event.id === 'fetch')).toBe(false);
		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:complete',
			id: 'read',
			output: 'cached result + resumed',
		}));
		expect(events.some((event) => event.type === 'node:error' && event.id === 'fetch')).toBe(false);
	});

	it('prefers restored completed output over top-level durable state', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-state-output-'));
		try {
			mkdirSync(join(workspace, 'scratchpad/tasks/demo'), { recursive: true });
			writeFileSync(
				join(workspace, 'scratchpad/tasks/demo/state.json'),
				JSON.stringify({ fetch: 'done' }),
				'utf-8',
			);

			const target: ExecutionTarget = {
				id: 'state-output-test',
				name: 'State Output Test',
				statePath: '@/scratchpad/tasks/demo/state.json',
				steps: [
					{ type: 'shell', id: 'fetch', label: 'Fetch', config: { command: 'exit 99' } },
					{ type: 'shell', id: 'read', label: 'Read', config: { command: 'printf "%s" "{{fetch.output}} + resumed"' } },
				],
			};

			const events = [];
			for await (const event of executeExecutionTarget(
				target,
				{ ...settings, workspace },
				undefined,
				undefined,
				undefined,
				'balanced',
				{ completedOutputs: new Map([['fetch', 'cached result']]) },
			)) events.push(event);

			expect(events.some((event) => event.type === 'node:start' && event.id === 'fetch')).toBe(false);
			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'read',
				output: 'cached result + resumed',
			}));
			expect(existsSync(join(workspace, 'scratchpad/tasks/demo/state.json'))).toBe(false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('reuses a completed condition answer during resume and runs the selected branch', async () => {
		const target: ExecutionTarget = {
			id: 'condition-resume-test',
			name: 'Condition Resume Test',
			steps: [
				{
					type: 'condition',
					id: 'gate',
					label: 'Gate',
					config: { question: 'Should the yes branch run?' },
					yes: [{ type: 'shell', id: 'yes-branch', label: 'Yes Branch', config: { command: 'printf yes' } }],
					no: [{ type: 'shell', id: 'no-branch', label: 'No Branch', config: { command: 'printf no' } }],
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
			{ completedOutputs: new Map([['gate', 'yes']]) },
		)) events.push(event);

		expect(events.some((event) => event.type === 'node:start' && event.id === 'gate')).toBe(false);
		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:complete',
			id: 'yes-branch',
			output: 'yes',
		}));
		expect(events.some((event) => event.type === 'node:start' && event.id === 'no-branch')).toBe(false);
	});
});

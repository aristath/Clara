import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('execution engine — loop steps', () => {
	it('skips completed loop step instances during resume', async () => {
		const target: ExecutionTarget = {
			id: 'loop-resume-test',
			name: 'Loop Resume Test',
			steps: [
				{ type: 'shell', id: 'items', label: 'Items', config: { command: 'printf "[\\"one\\",\\"two\\"]"' } },
				{
					type: 'loop',
					id: 'each',
					label: 'Each',
					config: { stepId: 'items', parseAs: 'json-array' },
					body: [{ type: 'shell', id: 'read', label: 'Read', config: { command: 'printf "%s" "{{item}}"' } }],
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
			{ completedOutputs: new Map([['each[0]/read', 'cached one']]) },
		)) events.push(event);

		expect(events.some((event) =>
			event.type === 'node:start' && event.id === 'read' && event.loopPath === 'each[0]'
		)).toBe(false);
		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:start',
			id: 'read',
			loopPath: 'each[1]',
		}));
		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:complete',
			id: 'each',
			output: expect.stringContaining('- 0: cached one'),
		}));
	});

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

	it('reads loop items from a file-backed source', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-loop-source-'));
		try {
			mkdirSync(join(workspace, 'scratchpad/tasks/demo'), { recursive: true });
			writeFileSync(
				join(workspace, 'scratchpad/tasks/demo/items.json'),
				JSON.stringify([{ symbol: 'AAA' }, { symbol: 'BBB' }]),
				'utf-8',
			);

			const target: ExecutionTarget = {
				id: 'file-loop-source-test',
				name: 'File Loop Source Test',
				steps: [
					{
						type: 'loop',
						id: 'each',
						label: 'Each',
						config: {
							itemsFrom: '@/scratchpad/tasks/demo/items.json',
							parseAs: 'json-array',
						},
						body: [
							{
								type: 'shell',
								id: 'echo',
								label: 'Echo',
								config: { command: 'printf "%s" "{{item.symbol}}"' },
							},
						],
					},
				],
			};

			const events = [];
			for await (const event of executeExecutionTarget(target, { ...settings, workspace })) events.push(event);

			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'echo',
				loopPath: 'each[0]',
				output: 'AAA',
			}));
			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'echo',
				loopPath: 'each[1]',
				output: 'BBB',
			}));
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('uses a single durable state file to resume a file-backed loop', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-durable-state-'));
		const statePath = '@/scratchpad/tasks/demo/state.json';
		const itemsPath = join(workspace, 'scratchpad/tasks/demo/items.json');
		const seenPath = join(workspace, 'scratchpad/tasks/demo/seen.txt');
		try {
			const initialTarget: ExecutionTarget = {
				id: 'durable-state-test',
				name: 'Durable State Test',
				statePath,
				steps: [
					{
						type: 'shell',
						id: 'write-items',
						label: 'Write Items',
						config: {
							command: 'mkdir -p @/scratchpad/tasks/demo && printf "%s" \'["A","B"]\' > @/scratchpad/tasks/demo/items.json && : > @/scratchpad/tasks/demo/seen.txt',
						},
					},
					{
						type: 'loop',
						id: 'each',
						label: 'Each',
						config: {
							itemsFrom: '@/scratchpad/tasks/demo/items.json',
							parseAs: 'json-array',
						},
						body: [
							{
								type: 'shell',
								id: 'record',
								label: 'Record',
								config: {
									command: 'printf "%s\\n" "{{item}}" >> @/scratchpad/tasks/demo/seen.txt; [ "{{item}}" != "B" ]',
								},
							},
						],
					},
				],
			};

			const firstEvents = [];
			for await (const event of executeExecutionTarget(initialTarget, { ...settings, workspace })) firstEvents.push(event);

			expect(firstEvents).toContainEqual(expect.objectContaining({
				type: 'node:error',
				id: 'record',
				loopPath: 'each[1]',
			}));
			expect(readFileSync(seenPath, 'utf-8')).toBe('A\nB\n');
			expect(JSON.parse(readFileSync(join(workspace, 'scratchpad/tasks/demo/state.json'), 'utf-8'))).toEqual({
				'write-items': 'done',
				each: 'B',
				'each[1]/record': 'B',
			});

			const resumedTarget: ExecutionTarget = {
				...initialTarget,
				steps: [
					initialTarget.steps[0],
					{
						...initialTarget.steps[1],
						body: [
							{
								type: 'shell',
								id: 'record',
								label: 'Record',
								config: {
									command: 'printf "%s\\n" "{{item}}" >> @/scratchpad/tasks/demo/seen.txt',
								},
							},
						],
					} as Extract<ExecutionTarget['steps'][number], { type: 'loop' }>,
				],
			};

			const secondEvents = [];
			for await (const event of executeExecutionTarget(resumedTarget, { ...settings, workspace })) secondEvents.push(event);

			expect(secondEvents.some((event) => event.type === 'node:start' && event.id === 'write-items')).toBe(false);
			expect(secondEvents).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'record',
				loopPath: 'each[1]',
				output: '(no output)',
			}));
			expect(readFileSync(seenPath, 'utf-8')).toBe('A\nB\nB\n');
			expect(existsSync(join(workspace, 'scratchpad/tasks/demo/state.json'))).toBe(false);
			expect(existsSync(itemsPath)).toBe(true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('resumes a file-backed loop at the active child step for the current item', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-child-state-'));
		const taskDir = join(workspace, 'scratchpad/tasks/demo');
		try {
			mkdirSync(taskDir, { recursive: true });
			writeFileSync(join(taskDir, 'items.json'), JSON.stringify(['A', 'B']), 'utf-8');
			writeFileSync(join(taskDir, 'seen.txt'), '', 'utf-8');
			writeFileSync(join(taskDir, 'state.json'), JSON.stringify({
				'write-items': 'done',
				each: 'B',
				'each[1]/second': 'B',
			}), 'utf-8');

			const target: ExecutionTarget = {
				id: 'child-state-test',
				name: 'Child State Test',
				statePath: '@/scratchpad/tasks/demo/state.json',
				steps: [
					{
						type: 'shell',
						id: 'write-items',
						label: 'Write Items',
						config: { command: 'echo should-not-run >&2; exit 99' },
					},
					{
						type: 'loop',
						id: 'each',
						label: 'Each',
						config: {
							itemsFrom: '@/scratchpad/tasks/demo/items.json',
							parseAs: 'json-array',
						},
						body: [
							{
								type: 'shell',
								id: 'first',
								label: 'First',
								config: { command: 'printf "first:%s\\n" "{{item}}" >> @/scratchpad/tasks/demo/seen.txt' },
							},
							{
								type: 'shell',
								id: 'second',
								label: 'Second',
								config: { command: 'printf "second:%s\\n" "{{item}}" >> @/scratchpad/tasks/demo/seen.txt' },
							},
						],
					},
				],
			};

			const events = [];
			for await (const event of executeExecutionTarget(target, { ...settings, workspace })) events.push(event);

			expect(events.some((event) => event.type === 'node:start' && event.id === 'write-items')).toBe(false);
			expect(events.some((event) => event.type === 'node:start' && event.id === 'first')).toBe(false);
			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'second',
				loopPath: 'each[1]',
			}));
			expect(readFileSync(join(taskDir, 'seen.txt'), 'utf-8')).toBe('second:B\n');
			expect(existsSync(join(taskDir, 'state.json'))).toBe(false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('rewinds an active loop child to local steps that produce required template outputs', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-child-output-state-'));
		const taskDir = join(workspace, 'scratchpad/tasks/demo');
		try {
			mkdirSync(taskDir, { recursive: true });
			writeFileSync(join(taskDir, 'items.json'), JSON.stringify(['A', 'B']), 'utf-8');
			writeFileSync(join(taskDir, 'seen.txt'), '', 'utf-8');
			writeFileSync(join(taskDir, 'state.json'), JSON.stringify({
				'write-items': 'done',
				each: 'B',
				'each[1]/second': 'B',
			}), 'utf-8');

			const target: ExecutionTarget = {
				id: 'child-output-state-test',
				name: 'Child Output State Test',
				statePath: '@/scratchpad/tasks/demo/state.json',
				steps: [
					{
						type: 'shell',
						id: 'write-items',
						label: 'Write Items',
						config: { command: 'echo should-not-run >&2; exit 99' },
					},
					{
						type: 'loop',
						id: 'each',
						label: 'Each',
						config: {
							itemsFrom: '@/scratchpad/tasks/demo/items.json',
							parseAs: 'json-array',
						},
						body: [
							{
								type: 'shell',
								id: 'first',
								label: 'First',
								config: { command: 'printf "first:%s" "{{item}}"' },
							},
							{
								type: 'shell',
								id: 'second',
								label: 'Second',
								config: { command: 'printf "%s\\n" "{{first.output}} -> {{item}}" >> @/scratchpad/tasks/demo/seen.txt' },
							},
						],
					},
				],
			};

			const events = [];
			for await (const event of executeExecutionTarget(target, { ...settings, workspace })) events.push(event);

			expect(events.some((event) => event.type === 'node:start' && event.id === 'write-items')).toBe(false);
			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'first',
				loopPath: 'each[1]',
				output: 'first:B',
			}));
			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'second',
				loopPath: 'each[1]',
			}));
			expect(readFileSync(join(taskDir, 'seen.txt'), 'utf-8')).toBe('first:B -> B\n');
			expect(existsSync(join(taskDir, 'state.json'))).toBe(false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('keeps nested durable loop state scoped to the loop instance', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-nested-state-'));
		const taskDir = join(workspace, 'scratchpad/tasks/demo');
		const seenPath = join(taskDir, 'seen.txt');
		try {
			const target: ExecutionTarget = {
				id: 'nested-loop-state-test',
				name: 'Nested Loop State Test',
				statePath: '@/scratchpad/tasks/demo/state.json',
				steps: [
					{
						type: 'shell',
						id: 'write-outer',
						label: 'Write Outer',
						config: {
							command: 'mkdir -p @/scratchpad/tasks/demo && printf "%s" \'["A"]\' > @/scratchpad/tasks/demo/outer.json && : > @/scratchpad/tasks/demo/seen.txt',
						},
					},
					{
						type: 'loop',
						id: 'outer',
						label: 'Outer',
						config: {
							itemsFrom: '@/scratchpad/tasks/demo/outer.json',
							parseAs: 'json-array',
						},
						body: [
							{
								type: 'shell',
								id: 'write-inner',
								label: 'Write Inner',
								config: {
									command: 'printf "q1\\nq2\\n" > @/scratchpad/tasks/demo/queries.txt',
								},
							},
							{
								type: 'loop',
								id: 'inner',
								label: 'Inner',
								config: {
									itemsFrom: '@/scratchpad/tasks/demo/queries.txt',
									parseAs: 'lines',
								},
								body: [
									{
										type: 'shell',
										id: 'record',
										label: 'Record',
										config: {
											command: 'printf "%s:%s\\n" "{{outer.item}}" "{{item}}" >> @/scratchpad/tasks/demo/seen.txt',
										},
									},
								],
							},
						],
					},
				],
			};

			const events = [];
			for await (const event of executeExecutionTarget(target, { ...settings, workspace })) events.push(event);

			expect(events.some((event) => event.type === 'node:error')).toBe(false);
			expect(readFileSync(seenPath, 'utf-8')).toBe('A:q1\nA:q2\n');
			expect(existsSync(join(taskDir, 'state.json'))).toBe(false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('resumes a nested durable loop at the active inner loop', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'assistant-nested-resume-'));
		const taskDir = join(workspace, 'scratchpad/tasks/demo');
		const seenPath = join(taskDir, 'seen.txt');
		try {
			const initialTarget: ExecutionTarget = {
				id: 'nested-loop-resume-test',
				name: 'Nested Loop Resume Test',
				statePath: '@/scratchpad/tasks/demo/state.json',
				steps: [
					{
						type: 'shell',
						id: 'write-outer',
						label: 'Write Outer',
						config: {
							command: 'mkdir -p @/scratchpad/tasks/demo && printf "%s" \'["A"]\' > @/scratchpad/tasks/demo/outer.json && : > @/scratchpad/tasks/demo/seen.txt',
						},
					},
					{
						type: 'loop',
						id: 'outer',
						label: 'Outer',
						config: {
							itemsFrom: '@/scratchpad/tasks/demo/outer.json',
							parseAs: 'json-array',
						},
						body: [
							{
								type: 'shell',
								id: 'write-inner',
								label: 'Write Inner',
								config: {
									command: 'printf "write-inner\\n" >> @/scratchpad/tasks/demo/seen.txt && printf "q1\\nq2\\n" > @/scratchpad/tasks/demo/queries.txt',
								},
							},
							{
								type: 'loop',
								id: 'inner',
								label: 'Inner',
								config: {
									itemsFrom: '@/scratchpad/tasks/demo/queries.txt',
									parseAs: 'lines',
								},
								body: [
									{
										type: 'shell',
										id: 'record',
										label: 'Record',
										config: {
											command: 'printf "%s:%s\\n" "{{outer.item}}" "{{item}}" >> @/scratchpad/tasks/demo/seen.txt; [ "{{item}}" != "q2" ]',
										},
									},
								],
							},
						],
					},
				],
			};

			const firstEvents = [];
			for await (const event of executeExecutionTarget(initialTarget, { ...settings, workspace })) firstEvents.push(event);

			expect(firstEvents).toContainEqual(expect.objectContaining({
				type: 'node:error',
				id: 'record',
				loopPath: 'outer[0]/inner[1]',
			}));
			expect(readFileSync(seenPath, 'utf-8')).toBe('write-inner\nA:q1\nA:q2\n');
			expect(JSON.parse(readFileSync(join(taskDir, 'state.json'), 'utf-8'))).toEqual({
				'write-outer': 'done',
				outer: 'A',
				'outer[0]/inner': 'q2',
				'outer[0]/inner[1]/record': 'q2',
			});

			const resumedTarget: ExecutionTarget = {
				...initialTarget,
				steps: [
					initialTarget.steps[0],
					{
						...initialTarget.steps[1],
						body: [
							{
								type: 'shell',
								id: 'write-inner',
								label: 'Write Inner',
								config: { command: 'echo should-not-run >&2; exit 99' },
							},
							{
								...(initialTarget.steps[1] as Extract<ExecutionTarget['steps'][number], { type: 'loop' }>).body[1],
								body: [
									{
										type: 'shell',
										id: 'record',
										label: 'Record',
										config: {
											command: 'printf "%s:%s\\n" "{{outer.item}}" "{{item}}" >> @/scratchpad/tasks/demo/seen.txt',
										},
									},
								],
							} as Extract<ExecutionTarget['steps'][number], { type: 'loop' }>,
						],
					} as Extract<ExecutionTarget['steps'][number], { type: 'loop' }>,
				],
			};

			const secondEvents = [];
			for await (const event of executeExecutionTarget(resumedTarget, { ...settings, workspace })) secondEvents.push(event);

			expect(secondEvents.some((event) => event.type === 'node:start' && event.id === 'write-outer')).toBe(false);
			expect(secondEvents.some((event) => event.type === 'node:start' && event.id === 'write-inner')).toBe(false);
			expect(secondEvents).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'record',
				loopPath: 'outer[0]/inner[1]',
			}));
			expect(readFileSync(seenPath, 'utf-8')).toBe('write-inner\nA:q1\nA:q2\nA:q2\n');
			expect(existsSync(join(taskDir, 'state.json'))).toBe(false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it('stops downstream steps when a loop child step fails', async () => {
		const target: ExecutionTarget = {
			id: 'loop-error-test',
			name: 'Loop Error Test',
			steps: [
				{ type: 'shell', id: 'items', label: 'Items', config: { command: 'printf "one\\ntwo\\n"' } },
				{
					type: 'loop',
					id: 'each',
					label: 'Each',
					config: { stepId: 'items', parseAs: 'lines' },
					body: [{ type: 'shell', id: 'fail', label: 'Fail', config: { command: 'exit 9' } }],
				},
				{ type: 'shell', id: 'after', label: 'After', config: { command: 'echo should-not-run' } },
			],
		};

		const events = [];
		for await (const event of executeExecutionTarget(target, settings)) events.push(event);

		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:error',
			id: 'fail',
			loopPath: 'each[0]',
		}));
		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:error',
			id: 'each',
			error: 'Child step failed',
		}));
		expect(events.some((event) => event.type === 'node:start' && event.id === 'after')).toBe(false);
		expect(events.some((event) => event.type === 'node:complete' && event.id === 'each')).toBe(false);
	});
});

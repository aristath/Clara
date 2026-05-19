import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('execution target step timeout', () => {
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

	it('stops an until step on a deterministic JSON condition', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-until-stop-'));
		const counterPath = join(dir, 'count.txt');
		try {
			const bumpCommand = `node -e 'const fs=require("fs");const p=${JSON.stringify(counterPath)};const n=fs.existsSync(p)?Number(fs.readFileSync(p,"utf8"))+1:1;fs.writeFileSync(p,String(n));console.log(JSON.stringify({attempt:n,previous:{{validate.valid.json?}}}))'`;
			const validateCommand = `node -e 'const fs=require("fs");const n=Number(fs.readFileSync(${JSON.stringify(counterPath)},"utf8"));console.log(JSON.stringify({valid:n>=2,attempt:n}))'`;
			const target: ExecutionTarget = {
				id: 'until-stop-test',
				name: 'Until Stop Test',
				steps: [
					{
						type: 'until',
						id: 'retry',
						label: 'Retry',
						config: { maxIterations: 5, stopStepId: 'validate', stopPath: 'valid', stopEquals: true },
						body: [
							{ type: 'shell', id: 'bump', label: 'Bump', config: { command: bumpCommand, outputType: 'json' } },
							{ type: 'shell', id: 'validate', label: 'Validate', config: { command: validateCommand, outputType: 'json' } },
						],
					},
					{ type: 'shell', id: 'after', label: 'After', config: { command: 'printf "%s" "{{validate.attempt}}"' } },
				],
			};

			const events = [];
			for await (const event of executeExecutionTarget(target, settings)) events.push(event);

			expect(events.filter((event) => event.type === 'node:start' && event.id === 'bump')).toHaveLength(2);
			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'retry',
				output: 'Approved',
			}));
			expect(events).toContainEqual(expect.objectContaining({
				type: 'node:complete',
				id: 'after',
				output: '2',
			}));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('stops downstream steps when an until body step fails', async () => {
		const target: ExecutionTarget = {
			id: 'until-error-test',
			name: 'Until Error Test',
			steps: [
				{
					type: 'until',
					id: 'retry',
					label: 'Retry',
					config: { condition: 'Is it done?', maxIterations: 3 },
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
			loopPath: 'retry[0]',
		}));
		expect(events).toContainEqual(expect.objectContaining({
			type: 'node:error',
			id: 'retry',
			error: 'Child step failed in iteration 1',
		}));
		expect(events.some((event) => event.type === 'node:start' && event.id === 'after')).toBe(false);
		expect(events.some((event) => event.type === 'node:complete' && event.id === 'retry')).toBe(false);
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

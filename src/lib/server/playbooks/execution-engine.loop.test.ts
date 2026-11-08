import { afterAll, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExecutionTarget } from "$lib/types/playbook-execution"
import { collectNativeExecution } from "./native-execution-test-support"
import type { Settings } from "$lib/types/settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "test-model",
	contextSize: 0,
	workspace: "~/.clara",
	mcpServers: [],
}

const playbookCwdRoot = mkdtempSync(join(tmpdir(), "clara-loop-playbook-cwd-"))

afterAll(() => {
	rmSync(playbookCwdRoot, { recursive: true, force: true })
})

function withTestPlaybookCwd<T extends ExecutionTarget>(target: T): T & { cwd: string } {
	return { ...target, cwd: target.cwd ?? join(playbookCwdRoot, target.id) }
}

describe("execution engine — loop steps", () => {
	it("skips completed loop step instances during resume", async () => {
		const target: ExecutionTarget = {
			id: "loop-resume-test",
			name: "Loop Resume Test",
			steps: [
				{ type: "shell", id: "items", label: "Items", config: { command: 'printf "[\\"one\\",\\"two\\"]"' } },
				{
					type: "loop",
					id: "each",
					label: "Each",
					config: { stepId: "items", parseAs: "json-array" },
					body: [{ type: "shell", id: "read", label: "Read", config: { command: 'printf "%s" "{{item}}"' } }],
				},
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings, {
			reasoningEffort: "medium",
			resume: { completedOutputs: new Map([["each[0]/read", "cached one"]]) },
		}))
			events.push(event)

		expect(
			events.some((event) => event.type === "node:start" && event.id === "read" && event.loopPath === "each[0]"),
		).toBe(false)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:start",
				id: "read",
				loopPath: "each[1]",
			}),
		)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "each",
				output: expect.stringContaining("- 0: cached one") as unknown as string,
			}),
		)
	})

	it("includes loopPath on events emitted inside loop iterations", async () => {
		const target: ExecutionTarget = {
			id: "loop-scope-test",
			name: "Loop Scope Test",
			steps: [
				{
					type: "shell",
					id: "items",
					label: "Items",
					config: { command: 'printf "one\\ntwo\\n"' },
				},
				{
					type: "loop",
					id: "each",
					label: "Each",
					config: { stepId: "items", parseAs: "lines" },
					body: [
						{
							type: "shell",
							id: "echo",
							label: "Echo",
							config: { command: "echo {{item}}" },
						},
					],
				},
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:start",
				id: "echo",
				loopPath: "each[0]",
			}),
		)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:start",
				id: "echo",
				loopPath: "each[1]",
			}),
		)
	})

	it("reads loop items from a file-backed source", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-loop-source-"))
		const playbookDir = join(workspace, "playbooks/artifacts/demo")
		const itemsPath = join(playbookDir, "items.json")
		try {
			mkdirSync(playbookDir, { recursive: true })
			writeFileSync(itemsPath, JSON.stringify([{ symbol: "AAA" }, { symbol: "BBB" }]), "utf-8")

			const target: ExecutionTarget = {
				id: "file-loop-source-test",
				name: "File Loop Source Test",
				steps: [
					{
						type: "loop",
						id: "each",
						label: "Each",
						config: {
							itemsFrom: itemsPath,
							parseAs: "json-array",
						},
						body: [
							{
								type: "shell",
								id: "echo",
								label: "Echo",
								config: { command: 'printf "%s" "{{item.symbol}}"' },
							},
						],
					},
				],
			}

			const events = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(target), { ...settings, workspace }))
				events.push(event)

			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "echo",
					loopPath: "each[0]",
					output: "AAA",
				}),
			)
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "echo",
					loopPath: "each[1]",
					output: "BBB",
				}),
			)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("uses a single durable state file to resume a file-backed loop", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-durable-state-"))
		const playbookDir = join(workspace, "playbooks/artifacts/demo")
		const statePath = join(playbookDir, "state.json")
		const itemsPath = join(playbookDir, "items.json")
		const seenPath = join(playbookDir, "seen.txt")
		try {
			const initialTarget: ExecutionTarget = {
				id: "durable-state-test",
				name: "Durable State Test",
				statePath,
				steps: [
					{
						type: "shell",
						id: "write-items",
						label: "Write Items",
						config: {
							command: `mkdir -p ${JSON.stringify(playbookDir)} && printf "%s" '["A","B"]' > ${JSON.stringify(itemsPath)} && : > ${JSON.stringify(seenPath)}`,
						},
					},
					{
						type: "loop",
						id: "each",
						label: "Each",
						config: {
							itemsFrom: itemsPath,
							parseAs: "json-array",
						},
						body: [
							{
								type: "shell",
								id: "record",
								label: "Record",
								config: {
									command: `printf "%s\\n" "{{item}}" >> ${JSON.stringify(seenPath)}; [ "{{item}}" != "B" ]`,
								},
							},
						],
					},
				],
			}

			const firstEvents = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(initialTarget), {
				...settings,
				workspace,
			}))
				firstEvents.push(event)

			expect(firstEvents).toContainEqual(
				expect.objectContaining({
					type: "node:error",
					id: "record",
					loopPath: "each[1]",
				}),
			)
			expect(readFileSync(seenPath, "utf-8")).toBe("A\nB\n")
			expect(JSON.parse(readFileSync(statePath, "utf-8"))).toEqual({
				"write-items": "done",
				each: "B",
				"each[1]/record": "B",
			})

			const resumedTarget: ExecutionTarget = {
				...initialTarget,
				steps: [
					initialTarget.steps[0],
					{
						...initialTarget.steps[1],
						body: [
							{
								type: "shell",
								id: "record",
								label: "Record",
								config: {
									command: `printf "%s\\n" "{{item}}" >> ${JSON.stringify(seenPath)}`,
								},
							},
						],
					} as Extract<ExecutionTarget["steps"][number], { type: "loop" }>,
				],
			}

			const secondEvents = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(resumedTarget), {
				...settings,
				workspace,
			}))
				secondEvents.push(event)

			expect(secondEvents.some((event) => event.type === "node:start" && event.id === "write-items")).toBe(false)
			expect(secondEvents).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "record",
					loopPath: "each[1]",
					output: "(no output)",
				}),
			)
			expect(readFileSync(seenPath, "utf-8")).toBe("A\nB\nB\n")
			expect(existsSync(statePath)).toBe(false)
			expect(existsSync(itemsPath)).toBe(true)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("resumes a file-backed loop at the active child step for the current item", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-child-state-"))
		const playbookDir = join(workspace, "playbooks/artifacts/demo")
		const statePath = join(playbookDir, "state.json")
		const itemsPath = join(playbookDir, "items.json")
		const seenPath = join(playbookDir, "seen.txt")
		try {
			mkdirSync(playbookDir, { recursive: true })
			writeFileSync(itemsPath, JSON.stringify(["A", "B"]), "utf-8")
			writeFileSync(seenPath, "", "utf-8")
			writeFileSync(
				statePath,
				JSON.stringify({
					"write-items": "done",
					each: "B",
					"each[1]/second": "B",
				}),
				"utf-8",
			)

			const target: ExecutionTarget = {
				id: "child-state-test",
				name: "Child State Test",
				statePath,
				steps: [
					{
						type: "shell",
						id: "write-items",
						label: "Write Items",
						config: { command: "echo should-not-run >&2; exit 99" },
					},
					{
						type: "loop",
						id: "each",
						label: "Each",
						config: {
							itemsFrom: itemsPath,
							parseAs: "json-array",
						},
						body: [
							{
								type: "shell",
								id: "first",
								label: "First",
								config: { command: `printf "first:%s\\n" "{{item}}" >> ${JSON.stringify(seenPath)}` },
							},
							{
								type: "shell",
								id: "second",
								label: "Second",
								config: { command: `printf "second:%s\\n" "{{item}}" >> ${JSON.stringify(seenPath)}` },
							},
						],
					},
				],
			}

			const events = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(target), { ...settings, workspace }))
				events.push(event)

			expect(events.some((event) => event.type === "node:start" && event.id === "write-items")).toBe(false)
			expect(events.some((event) => event.type === "node:start" && event.id === "first")).toBe(false)
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "second",
					loopPath: "each[1]",
				}),
			)
			expect(readFileSync(seenPath, "utf-8")).toBe("second:B\n")
			expect(existsSync(statePath)).toBe(false)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("rewinds an active loop child to local steps that produce required template outputs", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-child-output-state-"))
		const playbookDir = join(workspace, "playbooks/artifacts/demo")
		const statePath = join(playbookDir, "state.json")
		const itemsPath = join(playbookDir, "items.json")
		const seenPath = join(playbookDir, "seen.txt")
		try {
			mkdirSync(playbookDir, { recursive: true })
			writeFileSync(itemsPath, JSON.stringify(["A", "B"]), "utf-8")
			writeFileSync(seenPath, "", "utf-8")
			writeFileSync(
				statePath,
				JSON.stringify({
					"write-items": "done",
					each: "B",
					"each[1]/second": "B",
				}),
				"utf-8",
			)

			const target: ExecutionTarget = {
				id: "child-output-state-test",
				name: "Child Output State Test",
				statePath,
				steps: [
					{
						type: "shell",
						id: "write-items",
						label: "Write Items",
						config: { command: "echo should-not-run >&2; exit 99" },
					},
					{
						type: "loop",
						id: "each",
						label: "Each",
						config: {
							itemsFrom: itemsPath,
							parseAs: "json-array",
						},
						body: [
							{
								type: "shell",
								id: "first",
								label: "First",
								config: { command: 'printf "first:%s" "{{item}}"' },
							},
							{
								type: "shell",
								id: "second",
								label: "Second",
								config: {
									command: `printf "%s\\n" "{{first.output}} -> {{item}}" >> ${JSON.stringify(seenPath)}`,
								},
							},
						],
					},
				],
			}

			const events = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(target), { ...settings, workspace }))
				events.push(event)

			expect(events.some((event) => event.type === "node:start" && event.id === "write-items")).toBe(false)
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "first",
					loopPath: "each[1]",
					output: "first:B",
				}),
			)
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "second",
					loopPath: "each[1]",
				}),
			)
			expect(readFileSync(seenPath, "utf-8")).toBe("first:B -> B\n")
			expect(existsSync(statePath)).toBe(false)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("keeps nested durable loop state scoped to the loop instance", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-nested-state-"))
		const playbookDir = join(workspace, "playbooks/artifacts/demo")
		const statePath = join(playbookDir, "state.json")
		const outerPath = join(playbookDir, "outer.json")
		const queriesPath = join(playbookDir, "queries.txt")
		const seenPath = join(playbookDir, "seen.txt")
		try {
			const target: ExecutionTarget = {
				id: "nested-loop-state-test",
				name: "Nested Loop State Test",
				statePath,
				steps: [
					{
						type: "shell",
						id: "write-outer",
						label: "Write Outer",
						config: {
							command: `mkdir -p ${JSON.stringify(playbookDir)} && printf "%s" '["A"]' > ${JSON.stringify(outerPath)} && : > ${JSON.stringify(seenPath)}`,
						},
					},
					{
						type: "loop",
						id: "outer",
						label: "Outer",
						config: {
							itemsFrom: outerPath,
							parseAs: "json-array",
						},
						body: [
							{
								type: "shell",
								id: "write-inner",
								label: "Write Inner",
								config: {
									command: `printf "q1\\nq2\\n" > ${JSON.stringify(queriesPath)}`,
								},
							},
							{
								type: "loop",
								id: "inner",
								label: "Inner",
								config: {
									itemsFrom: queriesPath,
									parseAs: "lines",
								},
								body: [
									{
										type: "shell",
										id: "record",
										label: "Record",
										config: {
											command: `printf "%s:%s\\n" "{{outer.item}}" "{{item}}" >> ${JSON.stringify(seenPath)}`,
										},
									},
								],
							},
						],
					},
				],
			}

			const events = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(target), { ...settings, workspace }))
				events.push(event)

			expect(events.some((event) => event.type === "node:error")).toBe(false)
			expect(readFileSync(seenPath, "utf-8")).toBe("A:q1\nA:q2\n")
			expect(existsSync(statePath)).toBe(false)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("resumes a nested durable loop at the active inner loop", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-nested-resume-"))
		const playbookDir = join(workspace, "playbooks/artifacts/demo")
		const statePath = join(playbookDir, "state.json")
		const outerPath = join(playbookDir, "outer.json")
		const queriesPath = join(playbookDir, "queries.txt")
		const seenPath = join(playbookDir, "seen.txt")
		try {
			const initialTarget: ExecutionTarget = {
				id: "nested-loop-resume-test",
				name: "Nested Loop Resume Test",
				statePath,
				steps: [
					{
						type: "shell",
						id: "write-outer",
						label: "Write Outer",
						config: {
							command: `mkdir -p ${JSON.stringify(playbookDir)} && printf "%s" '["A"]' > ${JSON.stringify(outerPath)} && : > ${JSON.stringify(seenPath)}`,
						},
					},
					{
						type: "loop",
						id: "outer",
						label: "Outer",
						config: {
							itemsFrom: outerPath,
							parseAs: "json-array",
						},
						body: [
							{
								type: "shell",
								id: "write-inner",
								label: "Write Inner",
								config: {
									command: `printf "write-inner\\n" >> ${JSON.stringify(seenPath)} && printf "q1\\nq2\\n" > ${JSON.stringify(queriesPath)}`,
								},
							},
							{
								type: "loop",
								id: "inner",
								label: "Inner",
								config: {
									itemsFrom: queriesPath,
									parseAs: "lines",
								},
								body: [
									{
										type: "shell",
										id: "record",
										label: "Record",
										config: {
											command: `printf "%s:%s\\n" "{{outer.item}}" "{{item}}" >> ${JSON.stringify(seenPath)}; [ "{{item}}" != "q2" ]`,
										},
									},
								],
							},
						],
					},
				],
			}

			const firstEvents = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(initialTarget), {
				...settings,
				workspace,
			}))
				firstEvents.push(event)

			expect(firstEvents).toContainEqual(
				expect.objectContaining({
					type: "node:error",
					id: "record",
					loopPath: "outer[0]/inner[1]",
				}),
			)
			expect(readFileSync(seenPath, "utf-8")).toBe("write-inner\nA:q1\nA:q2\n")
			expect(JSON.parse(readFileSync(statePath, "utf-8"))).toEqual({
				"write-outer": "done",
				outer: "A",
				"outer[0]/inner": "q2",
				"outer[0]/inner[1]/record": "q2",
			})

			const resumedTarget: ExecutionTarget = {
				...initialTarget,
				steps: [
					initialTarget.steps[0],
					{
						...initialTarget.steps[1],
						body: [
							{
								type: "shell",
								id: "write-inner",
								label: "Write Inner",
								config: { command: "echo should-not-run >&2; exit 99" },
							},
							{
								...(
									initialTarget.steps[1] as Extract<
										ExecutionTarget["steps"][number],
										{ type: "loop" }
									>
								).body[1],
								body: [
									{
										type: "shell",
										id: "record",
										label: "Record",
										config: {
											command: `printf "%s:%s\\n" "{{outer.item}}" "{{item}}" >> ${JSON.stringify(seenPath)}`,
										},
									},
								],
							} as Extract<ExecutionTarget["steps"][number], { type: "loop" }>,
						],
					} as Extract<ExecutionTarget["steps"][number], { type: "loop" }>,
				],
			}

			const secondEvents = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(resumedTarget), {
				...settings,
				workspace,
			}))
				secondEvents.push(event)

			expect(secondEvents.some((event) => event.type === "node:start" && event.id === "write-outer")).toBe(false)
			expect(secondEvents.some((event) => event.type === "node:start" && event.id === "write-inner")).toBe(false)
			expect(secondEvents).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "record",
					loopPath: "outer[0]/inner[1]",
				}),
			)
			expect(readFileSync(seenPath, "utf-8")).toBe("write-inner\nA:q1\nA:q2\nA:q2\n")
			expect(existsSync(statePath)).toBe(false)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("stops downstream steps when a loop child step fails", async () => {
		const target: ExecutionTarget = {
			id: "loop-error-test",
			name: "Loop Error Test",
			steps: [
				{ type: "shell", id: "items", label: "Items", config: { command: 'printf "one\\ntwo\\n"' } },
				{
					type: "loop",
					id: "each",
					label: "Each",
					config: { stepId: "items", parseAs: "lines" },
					body: [{ type: "shell", id: "fail", label: "Fail", config: { command: "exit 9" } }],
				},
				{ type: "shell", id: "after", label: "After", config: { command: "echo should-not-run" } },
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:error",
				id: "fail",
				loopPath: "each[0]",
			}),
		)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:error",
				id: "each",
				error: "Child step failed",
			}),
		)
		expect(events.some((event) => event.type === "node:start" && event.id === "after")).toBe(false)
		expect(events.some((event) => event.type === "node:complete" && event.id === "each")).toBe(false)
	})
})

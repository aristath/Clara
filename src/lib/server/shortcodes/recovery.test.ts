import { afterAll, beforeAll, expect, it, vi } from "vitest"
import {
	chmodSync,
	mkdirSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { ShortcodeParser } from "./parser"
import { ShortcodeStore } from "./store"
import { executeShortcode } from "./runtime"
import type { ExecuteToolCallsInput } from "../chat/tool-execution"
import type { ToolCallPart, ToolResultPart } from "@clara/shared"
import { validateRecipe } from "./recipes"

const fixture = vi.hoisted(() => ({ executable: "", root: "", fault: "", executions: 0, resultFault: "" }))
vi.mock("../core/go-engine.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../core/go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (_executable: () => string, script: () => string) =>
			actual.createGoQuery(() => fixture.executable, script),
	}
})
vi.mock("../chat/run-state", () => ({
	emitRunParts: (run: { streamEvents: unknown[] }, parts: unknown[]) => run.streamEvents.push(...parts),
}))
vi.mock("../chat/tool-execution", () => ({
	executeToolCalls: (input: ExecuteToolCallsInput) => {
		fixture.executions++
		const call = input.toolCalls[0]
		input.onParts?.([
			{
				type: "tool_call",
				id: call.id!,
				name: call.function!.name!,
				args: JSON.parse(call.function!.arguments!) as Record<string, unknown>,
			},
			{ type: "tool_result", id: call.id!, name: call.function!.name!, result: "performed once" },
		])
		if (fixture.resultFault) {
			writeFileSync(fixture.fault, JSON.stringify({ op: "complete-action", phase: fixture.resultFault }))
			fixture.resultFault = ""
		}
		return Promise.resolve([])
	},
}))
beforeAll(() => {
	fixture.root = mkdtempSync(join(tmpdir(), "shortcode-recovery-"))
	fixture.fault = join(fixture.root, "fault.json")
	fixture.executable = join(fixture.root, "owner")
	// Relay to the real native owner, killing both processes once before request
	// delivery or after an actual reply. No mocked parser/store implementation.
	writeFileSync(
		fixture.executable,
		`#!${process.execPath}
const {spawn}=require('node:child_process')
const fs=require('node:fs')
const {createInterface}=require('node:readline')
const child=spawn(${JSON.stringify(resolve(".bin/shortcodes"))},[],{stdio:['pipe','pipe','inherit']})
const faultPath=${JSON.stringify(fixture.fault)}
let withheld
function die(){child.kill('SIGKILL');process.kill(process.pid,'SIGKILL')}
createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line)
 let fault
 try { fault=JSON.parse(fs.readFileSync(faultPath,'utf8')) } catch {}
 if(fault&&request.request.op===fault.op){
  fs.unlinkSync(faultPath)
  if(fault.phase==='before') return die()
  withheld=request.id
 }
 child.stdin.write(line+'\\n')
})
createInterface({input:child.stdout}).on('line',line=>{
 if(withheld!==undefined&&JSON.parse(line).id===withheld)return die()
 process.stdout.write(line+'\\n')
})
process.stdin.on('end',()=>child.kill())
child.on('exit',code=>process.exit(code??1))
`,
	)
	chmodSync(fixture.executable, 0o755)
})
afterAll(() => rmSync(fixture.root, { recursive: true, force: true }))
const definition = {
	description: "status",
	has_content: true,
	show_content: false,
	tool_call: "presence_write",
	tool_call_args: { text: "$content" },
}
for (const phase of ["before", "after"]) {
	it(`recovers streaming ${phase} a native reply without repeating accepted callbacks`, async () => {
		const events: unknown[] = []
		const parser = new ShortcodeParser(
			[{ recipe: validateRecipe("note", definition), revision: "fixture" }],
			(text) => events.push(["text", text]),
			(call) => events.push(["invoke", call.content, call.offset]),
		)
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			await parser.push("Before <note>one</note>")
			writeFileSync(fixture.fault, JSON.stringify({ op: "parser-step", phase }))
			await parser.push(" middle <note>two</note>")
			await parser.finish()
			expect(events).toEqual([
				["text", "Before "],
				["invoke", "one", 7],
				["text", " middle "],
				["invoke", "two", 31],
			])
			expect(parser.sourceText).toBe("Before <note>one</note> middle <note>two</note>")
			await parser.finish()
			await expect(parser.push("late")).rejects.toThrow("finished")
			expect(events).toHaveLength(4)
			expect(existsSync(fixture.fault)).toBe(false)
		} finally {
			await parser.close()
			warn.mockRestore()
		}
	})
	it(`recovers publication ${phase} a native reply with exact history and revision`, async () => {
		const store = new ShortcodeStore(join(fixture.root, `recipes-${phase}`))
		const first = await store.save("note", definition, "missing")
		const before = readFileSync(join(store.directory, "note.json"), "utf8")
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			writeFileSync(fixture.fault, JSON.stringify({ op: "publish", phase }))
			const saved = await store.save("note", { ...definition, description: "edited" }, first.revision)
			expect(store.readRecipe("note")).toEqual(saved)
			expect(store.history("note")).toEqual([first.revision])
			expect(readFileSync(join(store.directory, ".history", "note", first.revision + ".json"), "utf8")).toBe(
				before,
			)
			expect(readdirSync(store.directory).sort()).toEqual([".history", "note.json"])
			expect(existsSync(fixture.fault)).toBe(false)
		} finally {
			warn.mockRestore()
		}
	})
}

it("retains a recipe edit while its history directory is unavailable", async () => {
	const store = new ShortcodeStore(join(fixture.root, "blocked-history"))
	const first = await store.save("note", definition, "missing")
	mkdirSync(join(store.directory, ".history"))
	const blocked = join(store.directory, ".history", "note")
	writeFileSync(blocked, "unavailable directory")
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const saving = store.save("note", { ...definition, description: "retained edit" }, first.revision)
	let independent: Promise<unknown> | undefined
	try {
		await expect.poll(() => warn.mock.calls.length).toBeGreaterThan(0)
		expect(store.readRecipe("note").revision).toBe(first.revision)
		let healthy = false
		independent = store.save("healthy", { ...definition, description: "independent" }, "missing").then(() => {
			healthy = true
		})
		await expect.poll(() => healthy, { timeout: 1000 }).toBe(true)
	} finally {
		rmSync(blocked, { force: true })
		warn.mockRestore()
		await Promise.all([saving, independent])
	}
	const saved = await saving
	expect(saved.recipe.description).toBe("retained edit")
	expect(store.history("note")).toEqual([first.revision])
})

for (const op of ["plan-action", "complete-action"]) {
	for (const phase of ["before", "after"]) {
		it(`recovers ${op} ${phase} acknowledgment without repeating execution`, async () => {
			fixture.executions = 0
			const run = {
				id: `${op}-${phase}`,
				assistantMessageId: "message",
				streamEvents: [] as (ToolCallPart | ToolResultPart)[],
			}
			const invocation = {
				recipe: validateRecipe("note", definition),
				revision: "fixture",
				raw: "<note>once</note>",
				content: "once",
				props: {},
				notes: [],
				offset: 0,
			}
			const input = { run, requestIndex: 0, toolExposure: {}, workspace: fixture.root } as unknown as Parameters<
				typeof executeShortcode
			>[1]
			if (op === "plan-action") writeFileSync(fixture.fault, JSON.stringify({ op, phase }))
			else fixture.resultFault = phase
			const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
			try {
				const completed = await executeShortcode(invocation, input)
				expect(fixture.executions).toBe(1)
				expect(run.streamEvents.map((event) => event.type)).toEqual(["tool_call", "tool_result"])
				expect(completed.messages).toHaveLength(2)
				expect((await executeShortcode(invocation, input)).continuationKey).toBe(completed.continuationKey)
				expect(fixture.executions).toBe(1)
				expect(existsSync(fixture.fault)).toBe(false)
			} finally {
				warn.mockRestore()
			}
		})
	}
}

it("publishes native invocation plans before following text in the same parser chunk", async () => {
	fixture.executions = 0
	const run = {
		id: "ordered",
		assistantMessageId: "message",
		streamEvents: [] as (ToolCallPart | ToolResultPart | { type: "text"; text: string })[],
	}
	const tasks: ReturnType<typeof executeShortcode>[] = []
	const context = {
		run: { id: run.id, assistantMessageId: run.assistantMessageId },
		requestIndex: 0,
		generationAttempt: 0,
	}
	const parser = new ShortcodeParser(
		[{ recipe: validateRecipe("note", definition), revision: "fixture" }],
		(text) => run.streamEvents.push({ type: "text", text }),
		(invocation, plan) => {
			expect(plan).toBeDefined()
			tasks.push(
				executeShortcode(invocation, {
					run,
					requestIndex: 0,
					workspace: fixture.root,
					toolExposure: {},
					plan,
				} as unknown as Parameters<typeof executeShortcode>[1]),
			)
		},
		context,
	)
	context.run.id = "must not alter the parser snapshot"
	await parser.push("before<note>one</note>between<note>two</note>after")
	await parser.finish()
	await Promise.all(tasks)
	expect(fixture.executions).toBe(2)
	expect(
		run.streamEvents
			.filter((event) => event.type !== "tool_result")
			.map((event) => (event.type === "text" ? event.text : event.name)),
	).toEqual(["before", "presence_write", "between", "presence_write", "after"])
})

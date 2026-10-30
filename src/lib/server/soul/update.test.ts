import * as appRootModule from "../core/app-root"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { composeSoul, coreSoul, validateSoulDefinition, soulView, type SoulDefinition } from "@clara/shared"
import {
	isSoulUpdateEnabled,
	msUntilNextRun,
	renderPrompt,
	runSoulUpdate,
	runScheduledSoulUpdates,
	startSoulUpdate,
	stopSoulUpdate,
} from "./update"
import { loadProfiles } from "../core/users"
import { saveSoulDefinition, IdentityConflictError } from "../core/identity"

vi.mock("../core/users", async (importOriginal) => ({
	...(await importOriginal<typeof import("../core/users")>()),
	loadProfiles: vi.fn(() => Promise.resolve([])),
}))

// ---------------------------------------------------------------------------
// Mock state (hoisted so vi.mock factories can reach it)
// ---------------------------------------------------------------------------

interface SpawnBehavior {
	code: number | null
	stdout: string
	stderr?: string
}

const state: {
	behavior: (args: string[]) => SpawnBehavior
	calls: { args: string[]; stdin: string | null }[]
	llmQueue: string[]
	deviceSettings: Record<string, unknown>
	identity: {
		content: string
		soulDefinition?: SoulDefinition
		versions: { version: number; content: string; updatedAt: number }[]
		saved: string[]
		corruptSave: boolean
	}
	emitterStub(on: (event: string, fn: (...args: unknown[]) => void) => void): {
		on: (event: string, fn: (...args: unknown[]) => void) => unknown
	}
} = vi.hoisted(() => ({
	// scripted reaction-store CLI responses, keyed by subcommand
	behavior: (_args: string[]): SpawnBehavior => ({ code: 0, stdout: "null" }),
	calls: [] as { args: string[]; stdin: string | null }[],
	llmQueue: [] as string[],
	deviceSettings: { llmBaseUrl: "http://llm.test/v1", llmApiKey: "k", defaultModel: "test-model" },
	identity: {
		content: "SOUL v1",
		versions: [{ version: 1, content: "SOUL v1", updatedAt: 1 }],
		saved: [] as string[],
		corruptSave: false,
	},
	// minimal event-emitter stub used by the fake child process
	emitterStub(on: (event: string, fn: (...args: unknown[]) => void) => void) {
		return {
			on(event: string, fn: (...args: unknown[]) => void) {
				on(event, fn)
				return this
			},
		}
	},
}))

vi.mock("node:child_process", () => ({
	spawn: (_cmd: string, args: string[]) => {
		const cmdArgs = args.slice(1) // args[0] is the script path
		const handlers: Record<string, ((...args: unknown[]) => void)[]> = {}
		const track = (scope: string) => (event: string, fn: (...args: unknown[]) => void) => {
			;(handlers[`${scope}:${event}`] ??= []).push(fn)
		}
		let stdin = ""
		const child = {
			stdin: {
				write: (s: string) => {
					stdin += s
				},
				end: () => {
					state.calls.push({ args: cmdArgs, stdin: stdin || null })
				},
			},
			stdout: state.emitterStub(track("stdout")),
			stderr: state.emitterStub(track("stderr")),
			on: (event: string, fn: (...args: unknown[]) => void) => {
				track("child")(event, fn)
				return child
			},
			kill: () => undefined,
		}
		queueMicrotask(() => {
			const b = state.behavior(cmdArgs)
			const stderr = b.stderr
			if (b.stdout) (handlers["stdout:data"] ?? []).forEach((fn) => fn(Buffer.from(b.stdout)))
			if (stderr) (handlers["stderr:data"] ?? []).forEach((fn) => fn(Buffer.from(stderr)))
			;(handlers["child:close"] ?? []).forEach((fn) => fn(b.code))
		})
		return child
	},
}))

const draftText = (content: string) => JSON.stringify(soulView(coreSoul(content), "front"))

const REACTIONS = [
	{ user_id: "user-1", message_id: 10, type: "heart", message_content: "great answer", context_window: [] },
	{ user_id: "user-1", message_id: 11, type: "thumbs_down", message_content: "too long", context_window: [] },
]

const defaultBehavior = (args: string[]): SpawnBehavior => {
	const cmd = args[0]
	if (cmd === "count") return { code: 0, stdout: '[{"count":150}]' }
	if (cmd === "list") return { code: 0, stdout: JSON.stringify(REACTIONS) }
	if (cmd === "mark") return { code: 0, stdout: '{"ok":true,"updated":2}' }
	return { code: 1, stdout: "" }
}

const llmCalls: { model: string; messages: { role: string; content: string }[]; temperature?: number }[] = []

vi.mock("../llm/loop-protected-chat", () => ({
	createLoopProtectedChatCompletion: vi.fn(
		(
			_client: unknown,
			params: { model: string; messages: { role: string; content: string }[]; temperature?: number },
		) => {
			const next = state.llmQueue.shift()
			if (next === undefined) return Promise.reject(new Error("No scripted LLM response left"))
			llmCalls.push({
				model: params.model,
				messages: params.messages,
				temperature: params.temperature,
			})
			return Promise.resolve({ choices: [{ message: { content: next } }] })
		},
	),
}))

vi.mock("../core/identity", async (importOriginal) => ({
	...(await importOriginal<typeof import("../core/identity")>()),
	readIdentity: vi.fn(() => ({
		version: state.identity.versions[0]?.version ?? 0,
		content: state.identity.content,
		updatedAt: 1,
		...(state.identity.soulDefinition ? { soulDefinition: state.identity.soulDefinition } : {}),
	})),
	getIdentity: vi.fn(() => state.identity.content),
	saveIdentity: vi.fn((_key: string, content: string) => {
		state.identity.content = state.identity.corruptSave ? `CORRUPTED ${content}` : content
		state.identity.saved.push(content)
		state.identity.versions = [
			{ version: state.identity.versions.length + 1, content: state.identity.content, updatedAt: 2 },
			...state.identity.versions,
		]
		return state.identity.versions[0]
	}),
	listIdentityVersions: vi.fn(() => state.identity.versions),
	saveSoulDefinition: vi.fn((definition: SoulDefinition) => {
		state.identity.soulDefinition = state.identity.corruptSave
			? coreSoul("Damaged")
			: validateSoulDefinition(definition)
		state.identity.content = composeSoul(state.identity.soulDefinition)
		state.identity.saved.push(JSON.stringify(definition))
		state.identity.versions = [
			{ version: state.identity.versions.length + 1, content: state.identity.content, updatedAt: 2 },
			...state.identity.versions,
		]
		return { ...state.identity.versions[0], soulDefinition: state.identity.soulDefinition }
	}),
}))

vi.mock("../core/settings", () => ({
	loadDeviceSettings: () => state.deviceSettings,
}))

vi.mock("../integrations/llm", () => ({
	createLLMClient: vi.fn(() => "fake-client"),
}))

vi.mock("../tools/workflows/runtime", () => ({
	runMagiJob: vi.fn((prompt: string) => {
		const response = state.llmQueue.shift()
		if (response === undefined) return Promise.reject(new Error("No scripted MAGI response left"))
		llmCalls.push({ model: "magi", messages: [{ role: "user", content: prompt }] })
		return Promise.resolve(response)
	}),
}))

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const markCalls = () => state.calls.filter((call) => call.args[0] === "mark")

describe("soul update pipeline", () => {
	beforeEach(() => {
		state.calls.length = 0
		state.llmQueue.length = 0
		llmCalls.length = 0
		state.behavior = defaultBehavior
		state.deviceSettings = { llmBaseUrl: "http://llm.test/v1", llmApiKey: "k", defaultModel: "test-model" }
		state.identity.content = "SOUL v1"
		state.identity.soulDefinition = coreSoul("SOUL v1")
		state.identity.versions = [{ version: 1, content: "SOUL v1", updatedAt: 1 }]
		state.identity.saved.length = 0
		state.identity.corruptSave = false
		vi.mocked(loadProfiles).mockResolvedValue([{ id: "user-1", label: "User-1" }])
	})

	it("returns below-threshold without calling the LLM or marking reactions", async () => {
		state.behavior = (args) => (args[0] === "count" ? { code: 0, stdout: "[]" } : defaultBehavior(args))

		const result = await runSoulUpdate("manual")

		expect(result).toEqual({ status: "below-threshold" })
		expect(llmCalls).toHaveLength(0)
		expect(markCalls()).toHaveLength(0)
		expect(state.identity.saved).toHaveLength(0)
	})

	it("scopes scheduled reaction reads to each profile without reviewing the main SOUL twice", async () => {
		vi.mocked(loadProfiles).mockResolvedValueOnce([
			{ id: "user-1", label: "User-1" },
			{ id: "user-2", label: "User-2" },
		])
		state.behavior = () => ({ code: 0, stdout: "[]" })
		await runScheduledSoulUpdates()
		expect(state.calls.map((call) => call.args.slice(-2))).toEqual([
			["--user", "user-1"],
			["--user", "user-2"],
		])
	})
	it("scopes an internal SOUL update to the private profile's reactions", async () => {
		state.behavior = () => ({ code: 0, stdout: "[]" })
		await runSoulUpdate("manual", undefined, "clara")
		expect(state.calls.map((call) => call.args.slice(-2))).toEqual([["--user", "clara"]])
	})

	it("retains pending reactions when a newer identity supersedes the reviewed draft", async () => {
		state.llmQueue.push(
			"SUMMARIES",
			"CHANGE_WARRANTED: shorter",
			"CONSENSUS: approve",
			draftText("DRAFT"),
			"TALLY: 3/3",
		)
		vi.mocked(saveSoulDefinition).mockImplementationOnce(() => {
			throw new IdentityConflictError()
		})
		expect(await runSoulUpdate("manual", undefined, "user-2")).toEqual({ status: "identity-changed", reactions: 2 })
		expect(markCalls()).toHaveLength(0)
		expect(state.calls.every((call) => call.args.at(-1) === "user-2")).toBe(true)
	})

	it("marks processed and skips the save when the judge finds no change warranted", async () => {
		state.llmQueue.push("SUMMARIES", "NO_CHANGE_WARRANTED: patterns already captured in the soul")

		const result = await runSoulUpdate("manual")

		expect(result).toEqual({ status: "no-change", reason: "patterns already captured in the soul", reactions: 2 })
		expect(state.identity.saved).toHaveLength(0)
		expect(markCalls()).toHaveLength(1)
		expect(JSON.parse(markCalls()[0].stdin!)).toEqual(REACTIONS)
	})

	it("marks processed and stops when MAGI rejects the brief", async () => {
		state.llmQueue.push("SUMMARIES", "CHANGE_WARRANTED: be shorter", "CONSENSUS: reject — evidence too thin")

		const result = await runSoulUpdate("manual")

		expect(result).toEqual({ status: "magi-rejected", reactions: 2 })
		// summarize + judge + magi-brief — no draft attempts
		expect(llmCalls).toHaveLength(3)
		expect(state.identity.saved).toHaveLength(0)
		expect(markCalls()).toHaveLength(1)
	})

	it("gives up after 5 draft iterations when MAGI never reaches TALLY: 3/3", async () => {
		state.llmQueue.push("SUMMARIES", "CHANGE_WARRANTED: be shorter", "CONSENSUS: approve")
		for (let i = 1; i <= 5; i += 1) {
			state.llmQueue.push(draftText(`DRAFT ${i}`), "TALLY: 2/3 — still too vague")
		}

		const result = await runSoulUpdate("manual")

		expect(result).toEqual({ status: "not-approved", iterations: 5, reactions: 2 })
		const draftCalls = llmCalls.filter((call) => call.messages[0].content.includes("Produce a complete revised"))
		expect(draftCalls).toHaveLength(5)
		expect(state.identity.saved).toHaveLength(0)
		expect(markCalls()).toHaveLength(1)
	})

	it("saves the approved draft, verifies the write, and marks reactions processed", async () => {
		state.llmQueue.push(
			"SUMMARIES",
			"CHANGE_WARRANTED: be shorter",
			"CONSENSUS: approve",
			draftText("DRAFT 1"),
			"TALLY: 2/3 — keep the opener",
			draftText("DRAFT 2"),
			"TALLY: 3/3",
		)

		const result = await runSoulUpdate("manual")

		expect(result).toEqual({ status: "updated", version: 2, reactions: 2 })
		expect(state.identity.content).toBe("DRAFT 2")
		expect(state.identity.soulDefinition!.modules["SOUL-CORE-SUBCONSCIOUS.md"]).toBe("SOUL v1")
		expect(markCalls()).toHaveLength(1)
		expect(JSON.parse(markCalls()[0].stdin!)).toEqual(REACTIONS)
		// the second draft prompt must see the first review's feedback and the previous draft
		const secondDraft = llmCalls.find(
			(call) => call.model !== "magi" && call.messages[0].content.includes("DRAFT 1"),
		)
		expect(secondDraft?.messages[0].content).toContain("TALLY: 2/3 — keep the opener")
	})

	it("fails when the identity write does not survive read-back verification", async () => {
		state.llmQueue.push(
			"SUMMARIES",
			"CHANGE_WARRANTED: be shorter",
			"CONSENSUS: approve",
			draftText("DRAFT 1"),
			"TALLY: 3/3",
		)
		state.identity.corruptSave = true

		await expect(runSoulUpdate("manual")).rejects.toThrow("write verification failed")
		expect(markCalls()).toHaveLength(0)
	})

	it("passes the reaction JSON into the summarize prompt (non-string values are stringified)", async () => {
		state.llmQueue.push("SUMMARIES", "NO_CHANGE_WARRANTED: fine")
		await runSoulUpdate("manual")

		const summarizeCall = llmCalls[0]
		expect(summarizeCall.messages).toHaveLength(1)
		expect(summarizeCall.messages[0].role).toBe("user")
		expect(summarizeCall.messages[0].content).toContain('"message_content":"great answer"')
		expect(summarizeCall.messages[0].content).not.toContain("{{reactions}}")
	})
	it("reviews only the foreground modules and ordering, preserving the private identity", async () => {
		const original: SoulDefinition = {
			modules: {
				"SOUL-CORE.md": "Exact core\r\n  ",
				"SOUL-INNER.md": "Inner voice",
				"SOUL-UNUSED.md": "Unused",
				"SOUL-CORE-SUBCONSCIOUS.md": "Exact core\r\n  ",
				"SOUL-INNER-SUBCONSCIOUS.md": "Inner voice",
				"SOUL-UNUSED-SUBCONSCIOUS.md": "Unused",
			},
			compositions: {
				chat: ["SOUL-CORE.md"],
				subconscious: ["SOUL-CORE-SUBCONSCIOUS.md", "SOUL-INNER-SUBCONSCIOUS.md"],
				autonomy: ["SOUL-CORE-SUBCONSCIOUS.md"],
			},
		}
		state.identity.soulDefinition = original
		const draft = { ...soulView(original, "front"), compositions: { chat: ["SOUL-INNER.md", "SOUL-CORE.md"] } }
		const expected = validateSoulDefinition(original)
		expected.compositions.chat = draft.compositions.chat
		state.llmQueue.push(
			"SUMMARIES",
			"CHANGE_WARRANTED: ordering",
			"CONSENSUS: approve",
			JSON.stringify(draft),
			"TALLY: 3/3",
		)
		expect(await runSoulUpdate("manual")).toEqual({ status: "updated", version: 2, reactions: 2 })
		expect(state.identity.soulDefinition).toEqual(expected)
		expect(state.identity.saved.map((value) => JSON.parse(value) as unknown)).toEqual([expected])
		for (const call of llmCalls.slice(1)) expect(call.messages.at(-1)!.content).toContain("SOUL-UNUSED.md")
		expect(llmCalls.at(-1)!.messages.at(-1)!.content).toContain("chat composition:")
		expect(markCalls()).toHaveLength(1)
	})
	it("scopes private scheduled drafts and MAGI to the subconscious, preserving foreground words", async () => {
		const original = validateSoulDefinition(coreSoul("Front words"))
		original.modules["SOUL-CORE-SUBCONSCIOUS.md"] = "Private words"
		state.identity.soulDefinition = original
		state.llmQueue.push(
			"SUMMARIES",
			"CHANGE_WARRANTED: private growth",
			"CONSENSUS: approve",
			JSON.stringify({
				modules: { "SOUL-CORE.md": "Private growth" },
				compositions: {
					subconscious: ["SOUL-CORE.md"],
					autonomy: ["SOUL-CORE.md"],
				},
			}),
			"TALLY: 3/3",
		)
		expect(await runSoulUpdate("manual", undefined, "clara")).toMatchObject({ status: "updated" })
		expect(state.identity.soulDefinition.modules["SOUL-CORE.md"]).toBe("Front words")
		expect(state.identity.soulDefinition.modules["SOUL-CORE-SUBCONSCIOUS.md"]).toBe("Private growth")
		for (const call of llmCalls.slice(1)) expect(JSON.stringify(call)).not.toContain("Front words")
		expect(state.calls.every((call) => call.args.at(-1) === "clara")).toBe(true)
	})

	it("feeds invalid modular drafts back without reviewing or saving malformed definitions", async () => {
		state.identity.soulDefinition = coreSoul("Exact core")
		state.llmQueue.push("SUMMARIES", "CHANGE_WARRANTED: ordering", "CONSENSUS: approve")
		for (let i = 0; i < 5; i++) state.llmQueue.push('{"modules":{},"compositions":{}}')
		expect(await runSoulUpdate("manual")).toMatchObject({ status: "not-approved", iterations: 5 })
		expect(llmCalls).toHaveLength(8)
		expect(llmCalls.at(-1)!.messages.at(-1)!.content).toContain("SOUL-CORE.md is required")
		expect(state.identity.saved).toHaveLength(0)
	})
	it("keeps reactions pending if a concurrent edit supersedes a reviewed modular draft", async () => {
		state.identity.soulDefinition = coreSoul("Original")
		state.llmQueue.push(
			"SUMMARIES",
			"CHANGE_WARRANTED: clearer",
			"CONSENSUS: approve",
			draftText("New"),
			"TALLY: 3/3",
		)
		vi.mocked(saveSoulDefinition).mockImplementationOnce(() => {
			throw new IdentityConflictError()
		})
		expect(await runSoulUpdate("manual")).toMatchObject({ status: "identity-changed" })
		expect(markCalls()).toHaveLength(0)
	})
	it("verifies all module bodies and context ordering after publication", async () => {
		state.identity.soulDefinition = coreSoul("Original")
		state.identity.corruptSave = true
		state.llmQueue.push(
			"SUMMARIES",
			"CHANGE_WARRANTED: clearer",
			"CONSENSUS: approve",
			draftText("New"),
			"TALLY: 3/3",
		)
		await expect(runSoulUpdate("manual")).rejects.toThrow("write verification failed")
		expect(markCalls()).toHaveLength(0)
	})

	it("routes MAGI steps through durable spawned reviewers", async () => {
		state.llmQueue.push("SUMMARIES", "CHANGE_WARRANTED: be shorter", "CONSENSUS: reject")
		await runSoulUpdate("manual")
		const { runMagiJob } = await import("../tools/workflows/runtime")
		const call = vi.mocked(runMagiJob).mock.calls.at(-1)!
		expect(call[0]).toContain("SUMMARIES")
		expect(call[1]?.signal).toBeInstanceOf(AbortSignal)
	})
})

describe("renderPrompt", () => {
	it("substitutes every occurrence and JSON-stringifies non-string values", () => {
		const dir = mkdtempSync(join(tmpdir(), "soul-prompt-test-"))
		try {
			mkdirSync(join(dir, "data", "soul"), { recursive: true })
			writeFileSync(join(dir, "data", "soul", "test-prompt.md"), "{{a}} and {{b}} and {{a}}", "utf8")
			vi.spyOn(appRootModule, "appRoot").mockReturnValue(dir)
			expect(renderPrompt("test-prompt.md", { a: "X", b: { n: 1 } })).toBe('X and {"n":1} and X')
			expect(renderPrompt("test-prompt.md", { a: "My words include {{b}}", b: "replacement" })).toBe(
				"My words include {{b}} and replacement and My words include {{b}}",
			)
		} finally {
			vi.mocked(appRootModule.appRoot).mockRestore()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})

describe("toggle semantics", () => {
	it("is enabled by default and only an explicit false disables it", () => {
		expect(isSoulUpdateEnabled()).toBe(true)
		expect(isSoulUpdateEnabled({})).toBe(true)
		expect(isSoulUpdateEnabled({ soulUpdate: {} })).toBe(true)
		expect(isSoulUpdateEnabled({ soulUpdate: { enabled: undefined } })).toBe(true)
		expect(isSoulUpdateEnabled({ soulUpdate: { enabled: true } })).toBe(true)
		expect(isSoulUpdateEnabled({ soulUpdate: { enabled: false } })).toBe(false)
	})
})

describe("scheduling", () => {
	beforeEach(() => {
		state.calls.length = 0
		state.llmQueue.length = 0
		llmCalls.length = 0
		state.behavior = defaultBehavior
		state.deviceSettings = { llmBaseUrl: "http://llm.test/v1", llmApiKey: "k", defaultModel: "test-model" }
	})

	it("computes the milliseconds until the next local 03:00", () => {
		expect(msUntilNextRun(new Date("2026-08-21T02:59:00"))).toBe(60_000)
		expect(msUntilNextRun(new Date("2026-08-21T03:00:00"))).toBe(24 * 3600_000)
		expect(msUntilNextRun(new Date("2026-08-21T23:59:59"))).toBe(3 * 3600_000 + 1000)
	})

	afterEach(async () => {
		await stopSoulUpdate()
		vi.useRealTimers()
	})

	it("fires at 03:00 and re-arms for the next day", async () => {
		vi.mocked(loadProfiles).mockResolvedValue([{ id: "user-1", label: "User-1" }])
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-08-21T02:59:00"))
		state.behavior = (args) => (args[0] === "count" ? { code: 0, stdout: "[]" } : defaultBehavior(args))

		startSoulUpdate()
		expect(state.calls).toHaveLength(0)

		await vi.advanceTimersByTimeAsync(60_000)
		expect(state.calls.some((call) => call.args[0] === "count")).toBe(true)

		await vi.advanceTimersByTimeAsync(24 * 3600_000)
		expect(state.calls.filter((call) => call.args[0] === "count")).toHaveLength(2)
	})

	it("does not run when the setting disables soul update", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-08-21T02:59:00"))
		state.deviceSettings = {
			llmBaseUrl: "http://llm.test/v1",
			llmApiKey: "k",
			defaultModel: "test-model",
			soulUpdate: { enabled: false },
		}

		startSoulUpdate()
		await vi.advanceTimersByTimeAsync(60_000)

		expect(state.calls).toHaveLength(0)
		expect(llmCalls).toHaveLength(0)
	})
})

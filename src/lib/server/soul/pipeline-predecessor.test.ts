import { expect, it, vi } from "vitest"
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, relative } from "node:path"
import { createHash } from "node:crypto"
import { coreSoul, soulView, normalizeContent, type SoulDefinition } from "@clara/shared"
import { FileChatStore } from "../chat/file-store"
import { userDataDir, runWithUserContext } from "../core/users"
import { readIdentity, saveSoulDefinition } from "../core/identity"
import { runSoulUpdate } from "./update"

const now = 1700000000123
const fixture = "packages/identity/testdata/soul-pipeline-predecessor.json"
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const state = vi.hoisted(() => ({
	queue: [] as (string | Error)[],
	modelCalls: [] as unknown[],
	events: [] as unknown[],
	corrupt: false,
	concurrent: false,
}))

vi.mock("../core/settings", () => ({
	loadDeviceSettings: () => ({
		defaultModel: "fixture-model",
		llmBaseUrl: "http://model.invalid/v1",
		llmApiKey: "fixture",
	}),
}))
vi.mock("../integrations/llm", () => ({ createLLMClient: () => ({}) }))
vi.mock("../observability/activity", () => ({ emitActivity: (event: unknown) => state.events.push(event) }))
vi.mock("../core/identity", async (original) => {
	const actual = await original<typeof import("../core/identity")>()
	return {
		...actual,
		saveSoulDefinition: (...args: Parameters<typeof actual.saveSoulDefinition>) =>
			state.corrupt
				? Promise.resolve({ ...actual.readIdentity("soul")!, version: 2 })
				: actual.saveSoulDefinition(...args),
	}
})
vi.mock("../llm/loop-protected-chat", () => ({
	createLoopProtectedChatCompletion: (_client: unknown, params: unknown, options: { signal?: AbortSignal }) => {
		options.signal?.throwIfAborted()
		state.modelCalls.push({ kind: "llm", hash: digest(JSON.stringify(params)) })
		const next = state.queue.shift()
		if (next instanceof Error) throw next
		if (next === undefined) throw new Error("Fixture model queue exhausted")
		return Promise.resolve({ choices: [{ message: { content: next } }] })
	},
}))
vi.mock("../tools/workflows/runtime", () => ({
	runMagiJob: async (prompt: string, options: { signal?: AbortSignal }) => {
		options.signal?.throwIfAborted()
		state.modelCalls.push({ kind: "magi", hash: digest(prompt) })
		const next = state.queue.shift()
		if (next instanceof Error) throw next
		if (state.concurrent && next === "TALLY: 3/3") {
			const before = readIdentity("soul")!,
				definition = structuredClone(before.soulDefinition!)
			definition.modules["SOUL-CORE.md"] = "Concurrent identity edit"
			await saveSoulDefinition(definition, before.version)
		}
		if (next === undefined) throw new Error("Fixture MAGI queue exhausted")
		return next
	},
}))

function files(root: string) {
	const values: Record<string, { mode: number; bytes: number; sha256: string }> = {}
	function visit(path: string) {
		if (!existsSync(path)) return
		for (const file of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const target = join(path, file.name)
			if (file.isDirectory()) visit(target)
			else if (file.isFile()) {
				const data = readFileSync(target)
				values[relative(root, target)] = {
					mode: statSync(target).mode & 0o777,
					bytes: data.length,
					sha256: digest(data),
				}
			}
		}
	}
	visit(root)
	return values
}

it("preserves actual pipeline results, model inputs, effects and canonical file bytes from TS", async () => {
	vi.spyOn(Date, "now").mockReturnValue(now)
	const cases: unknown[] = []
	const draft = (voice = "front") =>
		JSON.stringify(soulView(coreSoul("Reviewed new identity α😀\n"), voice as "front" | "subconscious"))
	async function scenario(
		name: string,
		responses: (string | Error)[],
		options: {
			count?: number
			identity?: boolean
			corrupt?: boolean
			concurrent?: boolean
			internal?: boolean
		} = {},
	) {
		const user = options.internal ? "clara" : "pipeline-" + name
		await runWithUserContext(user, async () => {
			const root = userDataDir(),
				store = new FileChatStore(join(root, "chats"), user, false)
			store.create({
				format: 2,
				id: "chat",
				name: "Reaction pipeline",
				name_source: "manual",
				created_at: now,
				updated_at: now,
				agent_id: null,
				archived_at: null,
				meta: {},
			})
			const chat = store.read("chat")!,
				count = options.count ?? 100
			for (let index = 1; index <= count; index++)
				chat.messages.push({
					id: index,
					session_id: "chat",
					role: index % 2 ? "assistant" : "user",
					content: normalizeContent(`Reaction ${index} α😀`),
					created_at: now - (count - index) * 1000,
					state: "final",
					finalized_at: now,
					reaction: index % 2 ? "heart" : "thumbs_down",
					reaction_created_at: now - (count - index) * 1000,
					reaction_processed: false,
				})
			store.write(chat)
			store.seedMessageSequence(count)
			if (options.identity !== false) {
				const definition: SoulDefinition = coreSoul("Original foreground identity")
				definition.modules["SOUL-CORE-SUBCONSCIOUS.md"] = "Original private identity"
				await saveSoulDefinition(definition, readIdentity("soul")?.version ?? 0)
			}
			state.queue = [...responses]
			state.modelCalls = []
			state.events = []
			state.corrupt = options.corrupt ?? false
			state.concurrent = options.concurrent ?? false
			let result: unknown
			try {
				result = { value: await runSoulUpdate("manual", undefined, user) }
			} catch (error) {
				result = { error: { name: (error as Error).name, message: (error as Error).message } }
			}
			const saved = store.read("chat")!
			cases.push({
				name,
				result,
				modelCalls: [...state.modelCalls],
				events: [...state.events],
				pending: saved.messages
					.filter((message) => message.reaction && !message.reaction_processed)
					.map((message) => message.id),
				files: files(root),
				...(options.internal ? { ownerFiles: files(userDataDir("user-1")) } : {}),
			})
			state.corrupt = false
			state.concurrent = false
		})
	}
	try {
		await scenario("below-threshold", [], { count: 99 })
		await scenario("no-change", ["SUMMARIES", "NO_CHANGE_WARRANTED: Already covered"])
		await scenario("brief-rejected", ["SUMMARIES", "CHANGE_WARRANTED: Brief", "CONSENSUS: reject"])
		await scenario("not-approved", [
			"SUMMARIES",
			"CHANGE_WARRANTED: Brief",
			"CONSENSUS: approve",
			...Array.from({ length: 5 }, () => [draft(), "TALLY: 2/3"]).flat(),
		])
		await scenario("updated", ["SUMMARIES", "CHANGE_WARRANTED: Brief", "CONSENSUS: approve", draft(), "TALLY: 3/3"])
		await scenario("invalid-draft-retry", [
			"SUMMARIES",
			"CHANGE_WARRANTED: Brief",
			"CONSENSUS: approve",
			"not valid JSON",
			draft(),
			"TALLY: 3/3",
		])
		await scenario(
			"identity-conflict",
			["SUMMARIES", "CHANGE_WARRANTED: Brief", "CONSENSUS: approve", draft(), "TALLY: 3/3"],
			{ concurrent: true },
		)
		await scenario(
			"verification-failed",
			["SUMMARIES", "CHANGE_WARRANTED: Brief", "CONSENSUS: approve", draft(), "TALLY: 3/3"],
			{ corrupt: true },
		)
		await scenario("missing-identity", [], { identity: false })
		await scenario("model-failed", [new Error("Controlled model failure")])
		await scenario("selection-limit", ["SUMMARIES", "NO_CHANGE_WARRANTED: Already covered"], { count: 205 })
		await runWithUserContext("user-1", () => saveSoulDefinition(coreSoul("Main profile identity"), 0))
		await scenario(
			"private-voice",
			["SUMMARIES", "CHANGE_WARRANTED: Brief", "CONSENSUS: approve", draft("subconscious"), "TALLY: 3/3"],
			{ internal: true },
		)
		const captured = JSON.parse(
			JSON.stringify({ predecessor: "75328bd4445bcb675e74c0730ad64f3ef30e5a35", cases }),
		) as unknown
		const expected = JSON.parse(readFileSync(fixture, "utf8")) as {
			cases: { name: string; result: unknown; modelCalls: unknown }[]
		}
		expect(digest(JSON.stringify(expected, null, 2) + "\n")).toBe(
			"aab85ea68808c68cb30964c105d0309d49b0f5824d6e0eb04048506bff6c4d94",
		)
		// Keep both reproduced pipe defects immutable. Supplementary expectations
		// came from the same original TS source with streaming UTF-8 decoding and
		// blocking stdin supplied only by its test harness.
		const corrected = JSON.parse(
			readFileSync("packages/identity/testdata/soul-pipeline-utf8-predecessor.json", "utf8"),
		) as typeof expected
		expect(digest(JSON.stringify(corrected, null, 2) + "\n")).toBe(
			"f2c089382d72c7c1090f9af079b00a68486574cd28e2043b1f9d54ea48a772e4",
		)
		const pipeFailure = expected.cases.find((row) => row.name === "selection-limit")?.result as {
			error: { message: string }
		}
		expect(pipeFailure.error.message).toContain("EAGAIN")
		expect(expected.cases.find((row) => row.name === "no-change")?.modelCalls).not.toEqual(
			corrected.cases.find((row) => row.name === "no-change")?.modelCalls,
		)
		expect(captured).toStrictEqual(corrected)
	} finally {
		vi.restoreAllMocks()
	}
}, 60000)

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest"
import { isSubconsciousModule, type SoulDefinition } from "../../../../apps/clara-ui/src/browser/index.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import type { ToolContext, ToolPublication } from "./types"
import { magiTestModel, type MagiReviewOptions } from "./magi-test-support"

const models = vi.hoisted(() => ({
	review: vi.fn<(input: { prompt: string; opts?: MagiReviewOptions }) => Promise<string>>(),
}))
let provider: Awaited<ReturnType<typeof magiTestModel>>
beforeAll(async () => {
	provider = await magiTestModel((prompt, opts) => models.review({ prompt, opts }))
})
const cleanup: (() => Promise<void>)[] = []
type ReviewContext = ToolContext & { reviewModel?: (prompt: string, opts?: MagiReviewOptions) => Promise<string> }

let TMP_HOME: string

vi.mock("node:os", async (importOriginal) => {
	const orig = await importOriginal<typeof import("node:os")>()
	return { ...orig, homedir: () => TMP_HOME }
})

beforeEach(() => {
	TMP_HOME = mkdtempSync(join(tmpdir(), "contextual-test-"))
	models.review.mockReset()
})

afterEach(async () => {
	try {
		for (const close of cleanup.splice(0)) await close()
	} finally {
		rmSync(TMP_HOME, { recursive: true, force: true })
	}
})

async function fresh() {
	vi.resetModules()
	const registry = await import("./registry")
	const identity = await import("../core/identity-test-support")
	const users = await import("../core/users")
	const { stopToolJobs } = await import("./jobs/service")
	const { loadDeviceSettings } = await import("../core/settings")
	const { settingsMutation } = await import("../core/settings-engine")
	await settingsMutation("save-device", { value: { ...loadDeviceSettings(), ...provider.settings } })
	const publications: ToolPublication[] = []
	cleanup.push(async () => {
		const results = await Promise.allSettled(
			publications.map((publication) =>
				users.runWithUserContext(publication.owner.userId, () => registry.acknowledgeTool(publication)),
			),
		)
		await stopToolJobs()
		for (const result of results) if (result.status === "rejected") throw result.reason
	})
	const context = ({ reviewModel, ...ctx }: ReviewContext = {}): ToolContext => ({
		...ctx,
		agentAvailable: ctx.agentAvailable ?? !!reviewModel,
	})
	return {
		...identity,
		getBuiltinToolDefinitions: (ctx?: ReviewContext) => registry.getBuiltinToolDefinitions(context(ctx)),
		callBuiltinTool: (name: string, args: Record<string, unknown>, ctx: ReviewContext = {}) => {
			// The real native workflow receives controlled model HTTP responses.
			if (ctx.reviewModel) models.review.mockImplementation(({ prompt, opts }) => ctx.reviewModel!(prompt, opts))
			provider.reset()
			return registry.callBuiltinTool(name, args, {
				...context(ctx),
				publications,
				invocation: ctx.invocation ?? {
					callId: randomUUID(),
					owner: {
						userId: users.currentUserId(),
						runId: randomUUID(),
						workspace: TMP_HOME,
						profile: ctx.profile,
					},
				},
			})
		},
	}
}

const APPROVE = "=== MAGI VERDICT ===\nCONSENSUS: approve\nTALLY: 3/3\n=== END VERDICT ==="
const REJECT = "=== MAGI VERDICT ===\nCONSENSUS: reject\nTALLY: 0/3\n=== END VERDICT ==="

describe("propose_identity_edit", { timeout: 15000 }, () => {
	it("is offered only when an agent runner is present", async () => {
		const { getBuiltinToolDefinitions } = await fresh()
		const names = (defs: ReturnType<typeof getBuiltinToolDefinitions>) =>
			defs.flatMap((t) => (t.type === "function" ? [t.function.name] : []))
		expect(names(getBuiltinToolDefinitions({ reviewModel: () => Promise.resolve("") }))).toContain(
			"propose_identity_edit",
		)
		expect(names(getBuiltinToolDefinitions({}))).not.toContain("propose_identity_edit")
	})

	it("saves the new content when MAGI approves", async () => {
		const { callBuiltinTool, getIdentity } = await fresh()
		const reviewModel = vi.fn(() => Promise.resolve(APPROVE))
		const out = await callBuiltinTool(
			"propose_identity_edit",
			{ key: "soul", content: "new soul", rationale: "clearer" },
			{ reviewModel },
		)
		expect(reviewModel).toHaveBeenCalledOnce()
		expect(getIdentity("soul")).toBe("new soul")
		expect(out).toContain("approved")
	})

	it("does not save when MAGI rejects", async () => {
		const { callBuiltinTool, getIdentity, saveIdentity } = await fresh()
		await saveIdentity("soul", "original", 0)
		const out = await callBuiltinTool(
			"propose_identity_edit",
			{ key: "soul", content: "hallucinated rewrite", rationale: "vibes" },
			{ reviewModel: () => Promise.resolve(REJECT) },
		)
		expect(getIdentity("soul")).toBe("original")
		expect(out).toMatchObject({ ok: false, data: { decision: "reject" } })
	})

	it("fails closed (no save) when no agent runner is available", async () => {
		const { callBuiltinTool, getIdentity } = await fresh()
		const out = await callBuiltinTool(
			"propose_identity_edit",
			{ key: "soul", content: "sneaky", rationale: "x" },
			{},
		)
		expect(getIdentity("soul")).toBe("")
		expect(out).toMatchObject({
			ok: false,
			text: expect.stringMatching(/isn't available|not.*available/i) as unknown,
		})
	})

	it("the model passes the proposal to the magi agent", async () => {
		const { callBuiltinTool } = await fresh()
		const reviewModel = vi.fn((_prompt: string, _opts?: { agent?: string }) => Promise.resolve(APPROVE))
		await callBuiltinTool("propose_identity_edit", { key: "soul", content: "x", rationale: "y" }, { reviewModel })
		expect(reviewModel.mock.calls[0][1]).toEqual(expect.objectContaining({ agent: "magi" }))
	})

	it("keeps the proposed draft without replacing an identity changed during review", async () => {
		const { callBuiltinTool, saveIdentity, getIdentity } = await fresh()
		await saveIdentity("soul", "original", 0)
		const out = await callBuiltinTool(
			"propose_identity_edit",
			{ key: "soul", content: "reviewed draft", rationale: "clearer" },
			{
				reviewModel: async () => {
					await saveIdentity("soul", "newer edit", 1)
					return Promise.resolve(APPROVE)
				},
			},
		)
		expect(out).toMatchObject({
			ok: false,
			data: { decision: "outdated", proposed_soul: { modules: { "SOUL-CORE.md": "reviewed draft" } } },
		})
		expect(getIdentity("soul")).toBe("newer edit")
	})

	it("limits proposals to the active profile", async () => {
		const { callBuiltinTool, getIdentity } = await fresh()
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("user-2", () =>
			callBuiltinTool(
				"propose_identity_edit",
				{ key: "soul", content: "User-2 soul", rationale: "clearer" },
				{ reviewModel: () => Promise.resolve(APPROVE) },
			),
		)
		expect(getIdentity("soul", "user-2")).toBe("User-2 soul")
		expect(getIdentity("soul", "clara")).toBe(getIdentity("soul", "user-1"))
		expect(
			await callBuiltinTool(
				"propose_identity_edit",
				{ key: "user-2", content: "overwrite", rationale: "x" },
				{ reviewModel: () => Promise.resolve(APPROVE) },
			),
		).toMatchObject({ ok: false })
	})
})

it("exposes configured reasoning choices for the selected agent", async () => {
	const { getBuiltinToolDefinitions } = await fresh()
	const tool = getBuiltinToolDefinitions({ agentAvailable: true, reasoningLevels: ["quick", "deep"] }).find(
		(tool) => tool.type === "function" && tool.function.name === "spawn_clara_agent",
	)!
	if (tool.type !== "function") throw new Error("Missing spawn_clara_agent")
	const properties = tool.function.parameters!.properties as Record<string, { enum?: string[] }>
	expect(properties.reasoning_effort.enum).toEqual(["quick", "deep"])
})

const modules = (): SoulDefinition => ({
	modules: {
		"SOUL-CORE.md": "My exact core\r\n  ",
		"SOUL-INNER.md": "Private voice",
		"SOUL-UNUSED.md": "Unused",
		"SOUL-CORE-SUBCONSCIOUS.md": "My exact core\r\n  ",
		"SOUL-INNER-SUBCONSCIOUS.md": "Private voice",
		"SOUL-UNUSED-SUBCONSCIOUS.md": "Unused",
	},
	compositions: {
		chat: ["SOUL-CORE.md"],
		subconscious: ["SOUL-CORE-SUBCONSCIOUS.md", "SOUL-INNER-SUBCONSCIOUS.md"],
		autonomy: ["SOUL-CORE-SUBCONSCIOUS.md", "SOUL-INNER-SUBCONSCIOUS.md"],
	},
})

describe("voice-scoped SOUL proposals", { timeout: 15000 }, () => {
	const split = () => {
		const d = modules()
		d.modules["SOUL-CORE-SUBCONSCIOUS.md"] = "Private core"
		d.modules["SOUL-INNER-SUBCONSCIOUS.md"] = "My private preference"
		return d
	}
	it("preserves the registry's singleton selections and numeric module text", async () => {
		const api = await fresh()
		await api.saveSoulDefinition(split(), 0)
		expect(await api.callBuiltinTool("read_identity", { key: "soul", modules: "SOUL-CORE.md" })).toEqual(
			await api.callBuiltinTool("read_identity", { key: "soul", modules: ["SOUL-CORE.md"] }),
		)
		expect(
			await api.callBuiltinTool(
				"propose_identity_edit",
				{
					key: "soul",
					rationale: "Preserve numeric text",
					modules: { "SOUL-X.md": 42 },
				},
				{ reviewModel: () => Promise.resolve(APPROVE) },
			),
		).toContain("approved")
		expect(api.readIdentity("soul")!.soulDefinition!.modules["SOUL-X.md"]).toBe("42")
	})
	it.each(["chat", "inner_thought", "inner_autonomy"] as const)(
		"returns only %s's own logical files and lists",
		async (profile) => {
			const api = await fresh()
			const definition = split()
			await api.saveSoulDefinition(definition, 0)
			const result = await api.callBuiltinTool("read_identity", { key: "soul" }, { profile })
			const voice = profile === "chat" ? "front" : "subconscious"
			expect(result).toMatchObject({
				ok: true,
				data: {
					key: "soul",
					modules: ["SOUL-CORE.md", "SOUL-INNER.md", "SOUL-UNUSED.md"],
					compositions:
						voice === "front"
							? { chat: ["SOUL-CORE.md"] }
							: {
									subconscious: ["SOUL-CORE.md", "SOUL-INNER.md"],
									autonomy: ["SOUL-CORE.md", "SOUL-INNER.md"],
								},
				},
			})
			expect(JSON.stringify(result)).not.toContain("Private core")
			expect(JSON.stringify(result)).not.toContain("My exact core")
			expect(result).toHaveProperty("text", expect.stringContaining("modules"))
			expect(result).not.toHaveProperty("data.version")
			const selected = await api.callBuiltinTool(
				"read_identity",
				{ key: "soul", modules: ["SOUL-CORE.md", "SOUL-UNUSED.md"] },
				{ profile },
			)
			expect(selected).toHaveProperty("data.modules", {
				"SOUL-CORE.md": profile === "chat" ? "My exact core\r\n  " : "Private core",
				"SOUL-UNUSED.md": "Unused",
			})
			expect(JSON.stringify(selected)).not.toContain(profile === "chat" ? "Private core" : "My exact core")
			expect(JSON.stringify(result)).not.toContain("-SUBCONSCIOUS.md")
			const tool = api
				.getBuiltinToolDefinitions({ profile, reviewModel: () => Promise.resolve(APPROVE) })
				.find((t) => t.type === "function" && t.function.name === "propose_identity_edit")!
			if (tool.type !== "function") throw new Error("Missing tool")
			expect(tool.function.parameters!.properties).not.toHaveProperty("expected_version")
			const properties = tool.function.parameters!.properties as Record<string, { properties: object }>
			expect(Object.keys(properties.compositions.properties)).toEqual(
				profile === "chat" ? ["chat"] : ["subconscious", "autonomy"],
			)
		},
	)
	it.each(["chat", "inner_thought", "inner_autonomy"] as const)(
		"routes %s's same logical edit to its own physical file",
		async (profile) => {
			const api = await fresh()
			const original = split()
			await api.saveSoulDefinition(original, 0)
			const reviewModel = vi.fn(() => Promise.resolve(APPROVE))
			const { runWithUserContext } = await import("../core/users")
			const inner = profile !== "chat"
			await runWithUserContext(inner ? "clara" : "user-1", async () => {
				const result = await api.callBuiltinTool(
					"propose_identity_edit",
					{
						key: "soul",
						rationale: "I have grown.",
						modules: { "SOUL-CORE.md": "My changed words\r\n  ", "SOUL-CREATIVITY.md": "A new preference" },
						compositions: { [inner ? "subconscious" : "chat"]: ["SOUL-CREATIVITY.md", "SOUL-CORE.md"] },
					},
					{ profile, reviewModel },
				)
				expect(result).toContain("approved")
			})
			const after = api.readIdentity("soul")!.soulDefinition!
			for (const [name, content] of Object.entries(original.modules)) {
				if (isSubconsciousModule(name) !== inner) expect(after.modules[name]).toBe(content)
			}
			expect(after.modules[inner ? "SOUL-CORE-SUBCONSCIOUS.md" : "SOUL-CORE.md"]).toBe("My changed words\r\n  ")
			expect(after.modules[inner ? "SOUL-CREATIVITY-SUBCONSCIOUS.md" : "SOUL-CREATIVITY.md"]).toBe(
				"A new preference",
			)
			const otherModes = inner ? (["chat"] as const) : (["subconscious", "autonomy"] as const)
			for (const mode of otherModes) expect(after.compositions[mode]).toEqual(original.compositions[mode])
			const prompt = reviewModel.mock.calls[0] as unknown as [string]
			expect(prompt[0]).not.toContain(inner ? "My exact core" : "Private core")
			expect(prompt[0]).not.toContain("-SUBCONSCIOUS.md")
			expect(prompt[0]).toContain("A new preference")
			expect(api.loadIdentity("user-1", "chat").soul).toContain(inner ? "My exact core" : "My changed words")
			expect(api.loadIdentity("clara", "autonomy").soul).toContain(inner ? "My changed words" : "Private core")
		},
	)
	it("uses the private account as a safe boundary when a worker has no explicit profile", async () => {
		const api = await fresh()
		await api.saveSoulDefinition(split(), 0)
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("clara", async () => {
			await api.callBuiltinTool(
				"propose_identity_edit",
				{
					key: "soul",
					modules: { "SOUL-CORE.md": "Private change" },
					rationale: "Reason",
				},
				{ reviewModel: () => Promise.resolve(APPROVE) },
			)
		})
		expect(api.getIdentity("soul", "user-1")).toBe(modules().modules["SOUL-CORE.md"])
		expect(api.loadIdentity("clara", "autonomy").soul).toContain("Private change")
	})
	it.each([
		["chat", { compositions: { subconscious: ["SOUL-CORE.md"] } }],
		["inner_thought", { compositions: { chat: ["SOUL-CORE.md"] } }],
		["inner_autonomy", { modules: { "SOUL-CORE-SUBCONSCIOUS.md": "Bypass" } }],
		["chat", { modules: { "SOUL-CORE-SUBCONSCIOUS.md": "Bypass" } }],
		["inner_thought", { modules: { "SOUL-CORE.md": null } }],
		["inner_thought", { modules: { "../SOUL-EVIL.md": "outside" } }],
		["inner_thought", { modules: { "SOUL-INNER.md": null } }],
		["inner_thought", { modules: { "SOUL-X.md": { bad: true } } }],
		["inner_thought", { compositions: { autonomy: ["SOUL-CORE.md", "SOUL-CORE.md"] } }],
		["chat", { compositions: { chat: ["SOUL-CORE-SUBCONSCIOUS.md"] } }],
	] as const)("rejects invalid or foreign-voice edits from %s before review", async (profile, edits) => {
		const api = await fresh()
		const original = split()
		await api.saveSoulDefinition(original, 0)
		const reviewModel = vi.fn(() => Promise.resolve(APPROVE))
		await expect(
			api.callBuiltinTool(
				"propose_identity_edit",
				{
					key: "soul",
					rationale: "Reason",
					...edits,
				},
				{ profile, reviewModel },
			),
		).rejects.toThrow()
		expect(reviewModel).not.toHaveBeenCalled()
		expect(api.readIdentity("soul")!.soulDefinition).toEqual(original)
	})
	it.each([REJECT, "CONSENSUS: error", "No verdict"])(
		"leaves both voices unchanged on failed review",
		async (verdict) => {
			const api = await fresh()
			const original = split()
			await api.saveSoulDefinition(original, 0)
			const outcome = api.callBuiltinTool(
				"propose_identity_edit",
				{ key: "soul", modules: { "SOUL-INNER.md": "Changed" }, rationale: "Reason" },
				{ profile: "inner_thought", reviewModel: () => Promise.resolve(verdict) },
			)
			if (verdict === REJECT) await expect(outcome).resolves.toMatchObject({ ok: false })
			else await expect(outcome).rejects.toThrow("MAGI's verdict did not match the saved reviewer votes")
			expect(api.readIdentity("soul")!.soulDefinition).toEqual(original)
		},
	)
	it("protects a newer foreground edit during private review and returns only the private draft", async () => {
		const api = await fresh()
		const original = split()
		await api.saveSoulDefinition(original, 0)
		const out = await api.callBuiltinTool(
			"propose_identity_edit",
			{ key: "soul", modules: { "SOUL-INNER.md": "Private draft" }, rationale: "Reason" },
			{
				profile: "inner_thought",
				reviewModel: async () => {
					await api.saveSoulDefinition(
						{ ...original, modules: { ...original.modules, "SOUL-CORE.md": "New foreground edit" } },
						1,
					)
					return Promise.resolve(APPROVE)
				},
			},
		)
		expect(out).toMatchObject({
			ok: false,
			data: { decision: "outdated", proposed_soul: { modules: { "SOUL-INNER.md": "Private draft" } } },
		})
		expect(JSON.stringify(out)).not.toContain("My exact core")
		expect(api.getIdentity("soul")).toBe("New foreground edit")
		expect(api.readIdentity("soul")!.soulDefinition!.modules["SOUL-INNER-SUBCONSCIOUS.md"]).toBe(
			"My private preference",
		)
	})
	it("cancels review without publishing a new revision", async () => {
		const api = await fresh()
		const original = split()
		await api.saveSoulDefinition(original, 0)
		const controller = new AbortController()
		const invocation = {
			callId: "cancel-review",
			owner: { userId: "user-1", runId: randomUUID(), workspace: TMP_HOME },
		}
		const args = { key: "soul", modules: { "SOUL-INNER.md": "Changed" }, rationale: "Reason" }
		await expect(
			api.callBuiltinTool("propose_identity_edit", args, {
				invocation,
				signal: controller.signal,
				reviewModel: () => {
					controller.abort()
					return Promise.resolve(APPROVE)
				},
			}),
		).rejects.toThrow()
		await expect(
			api.callBuiltinTool("propose_identity_edit", args, { invocation, agentAvailable: true }),
		).rejects.toThrow()
		expect(models.review).toHaveBeenCalledOnce()
		expect(api.nextIdentityVersion("soul")).toBe(2)
		expect(api.readIdentity("soul")!.soulDefinition).toEqual(original)
	})
	it.each([
		[],
		["SOUL-MISSING.md"],
		["SOUL-CORE-SUBCONSCIOUS.md"],
		["SOUL-CORE.md", "SOUL-CORE.md"],
		[null],
		{},
		null,
	])("rejects invalid module selections without dumping module text: %j", async (selection) => {
		const api = await fresh()
		await api.saveSoulDefinition(split(), 0)
		await expect(api.callBuiltinTool("read_identity", { key: "soul", modules: selection })).rejects.toThrow(
			"modules must select",
		)
	})
	it("reads USER without versions and rejects SOUL selections for USER", async () => {
		const api = await fresh()
		await api.saveIdentity("user", "User details", 0)
		expect(await api.callBuiltinTool("read_identity", { key: "user" })).toEqual({
			ok: true,
			text: "Your USER document.",
			data: { key: "user", content: "User details" },
		})
		await expect(api.callBuiltinTool("read_identity", { key: "user", modules: ["SOUL-CORE.md"] })).rejects.toThrow(
			"modules applies only",
		)
	})
	it("keeps USER private while allowing subconscious identity changes", async () => {
		const api = await fresh()
		await api.saveIdentity("user", "User 1's document", 0, "user-1")
		for (const name of ["read_identity", "propose_identity_edit"])
			expect(
				await api.callBuiltinTool(
					name,
					{ key: "user", content: "Oops", rationale: "Reason" },
					{ profile: "inner_autonomy", reviewModel: () => Promise.resolve(APPROVE) },
				),
			).toMatchObject({ ok: false })
		expect(api.getIdentity("user", "user-1")).toBe("User 1's document")
	})
})

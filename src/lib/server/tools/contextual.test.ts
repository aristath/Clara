import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { validateSoulDefinition, soulView, isSubconsciousModule, type SoulDefinition } from "@clara/shared"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

let TMP_HOME: string

vi.mock("node:os", async (importOriginal) => {
	const orig = await importOriginal<typeof import("node:os")>()
	return { ...orig, homedir: () => TMP_HOME }
})

beforeEach(() => {
	TMP_HOME = mkdtempSync(join(tmpdir(), "contextual-test-"))
})

afterEach(() => rmSync(TMP_HOME, { recursive: true, force: true }))

async function fresh() {
	vi.resetModules()
	const contextual = await import("./contextual")
	const identity = await import("../core/identity-test-support")
	return { ...contextual, ...identity }
}

const APPROVE = "=== MAGI VERDICT ===\nCONSENSUS: approve\nTALLY: 3/3\n=== END VERDICT ==="
const REJECT = "=== MAGI VERDICT ===\nCONSENSUS: reject\nTALLY: 0/3\n=== END VERDICT ==="

describe("propose_identity_edit", () => {
	it("is offered only when an agent runner is present", async () => {
		const { getContextualToolDefinitions } = await fresh()
		const names = (defs: ReturnType<typeof getContextualToolDefinitions>) =>
			defs.flatMap((t) => (t.type === "function" ? [t.function.name] : []))
		expect(names(getContextualToolDefinitions({ agentRunner: () => Promise.resolve("") }))).toContain(
			"propose_identity_edit",
		)
		expect(names(getContextualToolDefinitions({}))).not.toContain("propose_identity_edit")
	})

	it("saves the new content when MAGI approves", async () => {
		const { callContextualTool, getIdentity } = await fresh()
		const agentRunner = vi.fn(() => Promise.resolve(APPROVE))
		const out = await callContextualTool(
			"propose_identity_edit",
			{ key: "soul", content: "new soul", rationale: "clearer" },
			{ agentRunner },
		)
		expect(agentRunner).toHaveBeenCalledOnce()
		expect(getIdentity("soul")).toBe("new soul")
		expect(out).toContain("approved")
	})

	it("does not save when MAGI rejects", async () => {
		const { callContextualTool, getIdentity, saveIdentity } = await fresh()
		await saveIdentity("soul", "original", 0)
		const out = await callContextualTool(
			"propose_identity_edit",
			{ key: "soul", content: "hallucinated rewrite", rationale: "vibes" },
			{ agentRunner: () => Promise.resolve(REJECT) },
		)
		expect(getIdentity("soul")).toBe("original")
		expect(out).toMatchObject({ ok: false, data: { decision: "reject" } })
	})

	it("fails closed (no save) when no agent runner is available", async () => {
		const { callContextualTool, getIdentity } = await fresh()
		const out = await callContextualTool(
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
		const { callContextualTool } = await fresh()
		const agentRunner = vi.fn((_prompt: string, _opts?: { agent?: string }) => Promise.resolve(APPROVE))
		await callContextualTool(
			"propose_identity_edit",
			{ key: "soul", content: "x", rationale: "y" },
			{ agentRunner },
		)
		expect(agentRunner.mock.calls[0][1]).toEqual({ agent: "magi" })
	})

	it("keeps the proposed draft without replacing an identity changed during review", async () => {
		const { callContextualTool, saveIdentity, getIdentity } = await fresh()
		await saveIdentity("soul", "original", 0)
		const out = await callContextualTool(
			"propose_identity_edit",
			{ key: "soul", content: "reviewed draft", rationale: "clearer" },
			{
				agentRunner: async () => {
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
		const { callContextualTool, getIdentity } = await fresh()
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("user-2", () =>
			callContextualTool(
				"propose_identity_edit",
				{ key: "soul", content: "User-2 soul", rationale: "clearer" },
				{ agentRunner: () => Promise.resolve(APPROVE) },
			),
		)
		expect(getIdentity("soul", "user-2")).toBe("User-2 soul")
		expect(getIdentity("soul", "clara")).toBe(getIdentity("soul", "user-1"))
		expect(
			await callContextualTool(
				"propose_identity_edit",
				{ key: "user-2", content: "overwrite", rationale: "x" },
				{ agentRunner: () => Promise.resolve(APPROVE) },
			),
		).toMatchObject({ ok: false })
	})
})

describe("spawn_clara_agent reasoning", () => {
	it("exposes configured choices and forwards an explicit effort to the worker runner", async () => {
		const { callContextualTool, getContextualToolDefinitions } = await fresh()
		const agentRunner = vi.fn<(prompt: string, opts?: import("./types").AgentRunOpts) => Promise<string>>(() =>
			Promise.resolve("done"),
		)
		const ctx = { agentRunner, reasoningLevels: ["quick", "deep"] }
		const tool = getContextualToolDefinitions(ctx).find(
			(tool) => tool.type === "function" && tool.function.name === "spawn_clara_agent",
		)!
		if (tool.type !== "function") throw new Error("Missing spawn_agent")
		const properties = tool.function.parameters!.properties as Record<string, { enum?: string[] }>
		expect(properties.reasoning_effort.enum).toEqual(["quick", "deep"])
		await callContextualTool("spawn_clara_agent", { prompt: "Check this", reasoning_effort: "deep" }, ctx)
		expect(agentRunner).toHaveBeenCalledWith("Check this", expect.objectContaining({ reasoningEffort: "deep" }))
		await callContextualTool("spawn_clara_agent", { prompt: "Simple task" }, ctx)
		expect(agentRunner.mock.calls.at(-1)![1]).not.toHaveProperty("reasoningEffort")
	})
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

describe("voice-scoped SOUL proposals", () => {
	const split = () => {
		const d = validateSoulDefinition(modules())
		d.modules["SOUL-CORE-SUBCONSCIOUS.md"] = "Private core"
		d.modules["SOUL-INNER-SUBCONSCIOUS.md"] = "My private preference"
		return d
	}
	it.each(["chat", "inner_thought", "inner_autonomy"] as const)(
		"returns only %s's own logical files and lists",
		async (profile) => {
			const api = await fresh()
			const definition = split()
			await api.saveSoulDefinition(definition, 0)
			const result = await api.callContextualTool("read_identity", { key: "soul" }, { profile })
			const voice = profile === "chat" ? "front" : "subconscious"
			expect(result).toMatchObject({
				ok: true,
				data: {
					key: "soul",
					modules: Object.keys(soulView(definition, voice).modules),
					compositions: soulView(definition, voice).compositions,
				},
			})
			expect(JSON.stringify(result)).not.toContain("Private core")
			expect(JSON.stringify(result)).not.toContain("My exact core")
			expect(result).toHaveProperty("text", expect.stringContaining("modules"))
			expect(result).not.toHaveProperty("data.version")
			const selected = await api.callContextualTool(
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
				.getContextualToolDefinitions({ profile, agentRunner: () => Promise.resolve(APPROVE) })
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
			const agentRunner = vi.fn(() => Promise.resolve(APPROVE))
			const { runWithUserContext } = await import("../core/users")
			const inner = profile !== "chat"
			await runWithUserContext(inner ? "clara" : "user-1", async () => {
				const result = await api.callContextualTool(
					"propose_identity_edit",
					{
						key: "soul",
						rationale: "I have grown.",
						modules: { "SOUL-CORE.md": "My changed words\r\n  ", "SOUL-CREATIVITY.md": "A new preference" },
						compositions: { [inner ? "subconscious" : "chat"]: ["SOUL-CREATIVITY.md", "SOUL-CORE.md"] },
					},
					{ profile, agentRunner },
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
			const prompt = agentRunner.mock.calls[0] as unknown as [string]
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
			await api.callContextualTool(
				"propose_identity_edit",
				{
					key: "soul",
					modules: { "SOUL-CORE.md": "Private change" },
					rationale: "Reason",
				},
				{ agentRunner: () => Promise.resolve(APPROVE) },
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
		["inner_thought", { modules: { "SOUL-X.md": 42 } }],
		["inner_thought", { compositions: { autonomy: ["SOUL-CORE.md", "SOUL-CORE.md"] } }],
		["chat", { compositions: { chat: ["SOUL-CORE-SUBCONSCIOUS.md"] } }],
	] as const)("rejects invalid or foreign-voice edits from %s before review", async (profile, edits) => {
		const api = await fresh()
		const original = split()
		await api.saveSoulDefinition(original, 0)
		const agentRunner = vi.fn(() => Promise.resolve(APPROVE))
		await expect(
			api.callContextualTool(
				"propose_identity_edit",
				{
					key: "soul",
					rationale: "Reason",
					...edits,
				},
				{ profile, agentRunner },
			),
		).rejects.toThrow()
		expect(agentRunner).not.toHaveBeenCalled()
		expect(api.readIdentity("soul")!.soulDefinition).toEqual(original)
	})
	it.each([REJECT, "CONSENSUS: error", "No verdict"])(
		"leaves both voices unchanged on failed review",
		async (verdict) => {
			const api = await fresh()
			const original = split()
			await api.saveSoulDefinition(original, 0)
			const out = await api.callContextualTool(
				"propose_identity_edit",
				{ key: "soul", modules: { "SOUL-INNER.md": "Changed" }, rationale: "Reason" },
				{ profile: "inner_thought", agentRunner: () => Promise.resolve(verdict) },
			)
			expect(out).toMatchObject({ ok: false })
			expect(api.readIdentity("soul")!.soulDefinition).toEqual(original)
		},
	)
	it("protects a newer foreground edit during private review and returns only the private draft", async () => {
		const api = await fresh()
		const original = split()
		await api.saveSoulDefinition(original, 0)
		const out = await api.callContextualTool(
			"propose_identity_edit",
			{ key: "soul", modules: { "SOUL-INNER.md": "Private draft" }, rationale: "Reason" },
			{
				profile: "inner_thought",
				agentRunner: async () => {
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
		await expect(
			api.callContextualTool(
				"propose_identity_edit",
				{
					key: "soul",
					modules: { "SOUL-INNER.md": "Changed" },
					rationale: "Reason",
				},
				{
					signal: controller.signal,
					agentRunner: () => {
						controller.abort()
						return Promise.resolve(APPROVE)
					},
				},
			),
		).rejects.toThrow()
		expect(api.nextIdentityVersion("soul")).toBe(2)
		expect(api.readIdentity("soul")!.soulDefinition).toEqual(original)
	})
	it.each([
		[],
		["SOUL-MISSING.md"],
		["SOUL-CORE-SUBCONSCIOUS.md"],
		["SOUL-CORE.md", "SOUL-CORE.md"],
		[null],
		"SOUL-CORE.md",
		null,
	])("rejects invalid module selections without dumping module text: %j", async (selection) => {
		const api = await fresh()
		await api.saveSoulDefinition(split(), 0)
		await expect(api.callContextualTool("read_identity", { key: "soul", modules: selection })).rejects.toThrow(
			"modules must select",
		)
	})
	it("reads USER without versions and rejects SOUL selections for USER", async () => {
		const api = await fresh()
		await api.saveIdentity("user", "User details", 0)
		expect(await api.callContextualTool("read_identity", { key: "user" })).toEqual({
			ok: true,
			text: "Your USER document.",
			data: { key: "user", content: "User details" },
		})
		await expect(
			api.callContextualTool("read_identity", { key: "user", modules: ["SOUL-CORE.md"] }),
		).rejects.toThrow("modules applies only")
	})
	it("keeps USER private while allowing subconscious identity changes", async () => {
		const api = await fresh()
		await api.saveIdentity("user", "User 1's document", 0, "user-1")
		for (const name of ["read_identity", "propose_identity_edit"])
			expect(
				await api.callContextualTool(
					name,
					{ key: "user", content: "Oops", rationale: "Reason" },
					{ profile: "inner_autonomy", agentRunner: () => Promise.resolve(APPROVE) },
				),
			).toMatchObject({ ok: false })
		expect(api.getIdentity("user", "user-1")).toBe("User 1's document")
	})
})

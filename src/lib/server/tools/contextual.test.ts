import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { coreSoul, type SoulDefinition } from "@clara/shared"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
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
	const identity = await import("../core/identity")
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
		saveIdentity("soul", "original", 0)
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
		saveIdentity("soul", "original", 0)
		const out = await callContextualTool(
			"propose_identity_edit",
			{ key: "soul", content: "reviewed draft", rationale: "clearer" },
			{
				agentRunner: () => {
					saveIdentity("soul", "newer edit", 1)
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

describe("spawn_agent reasoning", () => {
	it("exposes configured choices and forwards an explicit effort to the worker runner", async () => {
		const { callContextualTool, getContextualToolDefinitions } = await fresh()
		const agentRunner = vi.fn<(prompt: string, opts?: import("./types").AgentRunOpts) => Promise<string>>(() =>
			Promise.resolve("done"),
		)
		const ctx = { agentRunner, reasoningLevels: ["quick", "deep"] }
		const tool = getContextualToolDefinitions(ctx).find(
			(tool) => tool.type === "function" && tool.function.name === "spawn_agent",
		)!
		if (tool.type !== "function") throw new Error("Missing spawn_agent")
		const properties = tool.function.parameters!.properties as Record<string, { enum?: string[] }>
		expect(properties.reasoning_effort.enum).toEqual(["quick", "deep"])
		await callContextualTool("spawn_agent", { prompt: "Check this", reasoning_effort: "deep" }, ctx)
		expect(agentRunner).toHaveBeenCalledWith("Check this", expect.objectContaining({ reasoningEffort: "deep" }))
		await callContextualTool("spawn_agent", { prompt: "Simple task" }, ctx)
		expect(agentRunner.mock.calls.at(-1)![1]).not.toHaveProperty("reasoningEffort")
	})
})

const modules = (): SoulDefinition => ({
	modules: { "SOUL-CORE.md": "My exact core\r\n  ", "SOUL-INNER.md": "Private voice", "SOUL-UNUSED.md": "Unused" },
	compositions: {
		chat: ["SOUL-CORE.md"],
		subconscious: ["SOUL-CORE.md", "SOUL-INNER.md"],
		autonomy: ["SOUL-CORE.md", "SOUL-INNER.md"],
	},
})

describe("modular SOUL proposals", () => {
	it("lets Clara read every module and its JSON ordering without needing an agent or file tools", async () => {
		const api = await fresh()
		api.saveSoulDefinition(modules(), 0)
		const { runWithUserContext } = await import("../core/users")
		const result = await runWithUserContext("clara", () =>
			api.callContextualTool("read_identity", { key: "soul" }, { profile: "inner_thought" }),
		)
		expect(result).toMatchObject({ ok: true, data: { key: "soul", version: 1, ...modules() } })
		expect(
			api
				.getContextualToolDefinitions()
				.some((d) => d.type === "function" && d.function.name === "read_identity"),
		).toBe(true)
	})
	it("reviews and atomically publishes a coherent edit across modules and context orders, preserving omitted text", async () => {
		const api = await fresh()
		api.saveSoulDefinition(modules(), 0)
		const agentRunner = vi.fn(() => Promise.resolve(APPROVE))
		const args = {
			key: "soul",
			expected_version: 1,
			rationale: "My expression has changed across both voices.",
			modules: {
				"SOUL-INNER.md": null,
				"SOUL-OUTER.md": "New outward preference",
				"SOUL-NEW.md": "New private preference",
			},
			compositions: {
				chat: ["SOUL-CORE.md", "SOUL-OUTER.md"],
				subconscious: ["SOUL-NEW.md", "SOUL-CORE.md"],
				autonomy: ["SOUL-CORE.md", "SOUL-NEW.md"],
			},
		}
		const result = await api.callContextualTool("propose_identity_edit", args, { agentRunner })
		expect(result).toContain("approved")
		const saved = api.readIdentity("soul")!
		expect(saved.version).toBe(2)
		expect(saved.soulDefinition).toEqual({
			modules: {
				"SOUL-CORE.md": modules().modules["SOUL-CORE.md"],
				"SOUL-UNUSED.md": "Unused",
				"SOUL-OUTER.md": "New outward preference",
				"SOUL-NEW.md": "New private preference",
			},
			compositions: args.compositions,
		})
		const prompt = agentRunner.mock.calls[0] as unknown as [string]
		for (const text of [
			"SOUL-UNUSED.md",
			"Private voice",
			"New private preference",
			"Removed modules: SOUL-INNER.md",
			"subconscious composition:",
			args.rationale,
		])
			expect(prompt[0]).toContain(text)
		const manifest = JSON.parse(
			readFileSync(join(api.identityDirectory("soul"), "000002", "manifest.json"), "utf8"),
		) as { compositions: unknown }
		expect(manifest.compositions).toEqual(args.compositions)
		expect(api.listIdentityVersions("soul")).toHaveLength(2)
	})
	it("accepts ordering-only proposals without changing any module or another context", async () => {
		const api = await fresh()
		api.saveSoulDefinition(modules(), 0)
		await api.callContextualTool(
			"propose_identity_edit",
			{
				key: "soul",
				expected_version: 1,
				rationale: "Put my private voice first.",
				compositions: { subconscious: ["SOUL-INNER.md", "SOUL-CORE.md"] },
			},
			{ agentRunner: () => Promise.resolve(APPROVE) },
		)
		const saved = api.readIdentity("soul")!.soulDefinition!
		expect(saved.modules).toEqual(modules().modules)
		expect(saved.compositions).toEqual({
			...modules().compositions,
			subconscious: ["SOUL-INNER.md", "SOUL-CORE.md"],
		})
	})
	it.each([REJECT, "CONSENSUS: error", "No verdict"])(
		"leaves the entire identity unchanged on an unsuccessful review",
		async (verdict) => {
			const api = await fresh()
			api.saveSoulDefinition(modules(), 0)
			const out = await api.callContextualTool(
				"propose_identity_edit",
				{ key: "soul", expected_version: 1, modules: { "SOUL-INNER.md": "Changed" }, rationale: "Reason" },
				{ agentRunner: () => Promise.resolve(verdict) },
			)
			expect(out).toMatchObject({ ok: false })
			expect(api.readIdentity("soul")!.soulDefinition).toEqual(modules())
			expect(api.nextIdentityVersion("soul")).toBe(2)
		},
	)
	it.each([
		{ modules: { "SOUL-CORE.md": null } },
		{ modules: { "SOUL-INNER.md": null } },
		{ modules: { "../SOUL-EVIL.md": "outside" } },
		{ modules: { "SOUL-X.md": 42 } },
		{ modules: { "SOUL-NOT-THERE.md": null } },
		{ compositions: { chat: ["SOUL-CORE.md", "SOUL-CORE.md"] } },
		{ compositions: { chat: ["SOUL-MISSING.md"] } },
		{ compositions: { unknown: ["SOUL-CORE.md"] } },
		{ compositions: [] },
		{ content: "Flatten it" },
		{ content: "Ambiguous", modules: {} },
	])("rejects invalid proposals before spending time on MAGI or writing anything", async (edits) => {
		const api = await fresh()
		api.saveSoulDefinition(modules(), 0)
		const agentRunner = vi.fn(() => Promise.resolve(APPROVE))
		await expect(
			api.callContextualTool(
				"propose_identity_edit",
				{ key: "soul", expected_version: 1, rationale: "Reason", ...edits },
				{ agentRunner },
			),
		).rejects.toThrow()
		expect(agentRunner).not.toHaveBeenCalled()
		expect(api.readIdentity("soul")!.soulDefinition).toEqual(modules())
	})
	it("requires a read revision and rejects stale drafts before review", async () => {
		const api = await fresh()
		api.saveSoulDefinition(modules(), 0)
		const agentRunner = vi.fn(() => Promise.resolve(APPROVE))
		const args = { key: "soul", modules: { "SOUL-INNER.md": "Changed" }, rationale: "Reason" }
		await expect(api.callContextualTool("propose_identity_edit", args, { agentRunner })).rejects.toThrow(
			"expected_version",
		)
		expect(
			await api.callContextualTool("propose_identity_edit", { ...args, expected_version: 0 }, { agentRunner }),
		).toMatchObject({ ok: false, data: { decision: "outdated" } })
		expect(agentRunner).not.toHaveBeenCalled()
	})
	it("retains the complete proposed structure when another writer changes the SOUL during review", async () => {
		const api = await fresh()
		api.saveSoulDefinition(modules(), 0)
		const out = await api.callContextualTool(
			"propose_identity_edit",
			{
				key: "soul",
				expected_version: 1,
				compositions: { chat: ["SOUL-CORE.md", "SOUL-INNER.md"] },
				rationale: "Reason",
			},
			{
				agentRunner: () => {
					api.saveSoulDefinition(
						{ ...modules(), modules: { ...modules().modules, "SOUL-INNER.md": "Newer thought" } },
						1,
					)
					return Promise.resolve(APPROVE)
				},
			},
		)
		expect(out).toMatchObject({
			ok: false,
			data: {
				decision: "outdated",
				proposed_soul: {
					modules: modules().modules,
					compositions: { chat: ["SOUL-CORE.md", "SOUL-INNER.md"] },
				},
			},
		})
		expect(api.readIdentity("soul")!.soulDefinition!.modules["SOUL-INNER.md"]).toBe("Newer thought")
		expect(api.nextIdentityVersion("soul")).toBe(3)
	})
	it("does not publish if a review is cancelled even when its runner returns approval", async () => {
		const api = await fresh()
		api.saveSoulDefinition(modules(), 0)
		const controller = new AbortController()
		await expect(
			api.callContextualTool(
				"propose_identity_edit",
				{ key: "soul", expected_version: 1, modules: { "SOUL-INNER.md": "Changed" }, rationale: "Reason" },
				{
					signal: controller.signal,
					agentRunner: () => {
						controller.abort()
						return Promise.resolve(APPROVE)
					},
				},
			),
		).rejects.toThrow()
		expect(api.readIdentity("soul")!.soulDefinition).toEqual(modules())
	})
	it("lets private Clara propose to her shared SOUL without a foreground veto and keeps USER isolated", async () => {
		const api = await fresh()
		for (const tool of api.getContextualToolDefinitions({
			profile: "inner_thought",
			agentRunner: () => Promise.resolve(APPROVE),
		})) {
			if (tool.type === "function" && ["read_identity", "propose_identity_edit"].includes(tool.function.name)) {
				const properties = tool.function.parameters!.properties as { key: { enum: string[] } }
				expect(properties.key.enum).toEqual(["soul"])
			}
		}
		api.saveSoulDefinition(coreSoul("Original"), 0)
		api.saveIdentity("user", "Private user context", 0, "user-1")
		const { runWithUserContext } = await import("../core/users")
		const agentRunner = vi.fn(() => Promise.resolve(APPROVE))
		await runWithUserContext("clara", async () => {
			expect(
				await api.callContextualTool(
					"propose_identity_edit",
					{
						key: "soul",
						expected_version: 1,
						modules: { "SOUL-CORE.md": "My considered change" },
						rationale: "I have grown.",
					},
					{ profile: "inner_autonomy", agentRunner },
				),
			).toContain("approved")
			for (const name of ["read_identity", "propose_identity_edit"])
				expect(
					await api.callContextualTool(
						name,
						{ key: "user", content: "Oops", rationale: "Reason" },
						{ profile: "inner_autonomy", agentRunner },
					),
				).toMatchObject({ ok: false })
		})
		expect(agentRunner).toHaveBeenCalledOnce()
		expect(api.getIdentity("soul", "user-1")).toBe("My considered change")
		expect(api.getIdentity("user", "user-1")).toBe("Private user context")
		expect(api.getIdentity("soul", "user-2")).toBe("")
	})
})

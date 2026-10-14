import { describe, it, expect, beforeEach, vi } from "vitest"
import { mkdtempSync } from "node:fs"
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
			{ key: "clara", content: "new soul", rationale: "clearer" },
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
			{ key: "clara", content: "hallucinated rewrite", rationale: "vibes" },
			{ agentRunner: () => Promise.resolve(REJECT) },
		)
		expect(getIdentity("soul")).toBe("original")
		expect(out).toMatchObject({ ok: false, data: { decision: "reject" } })
	})

	it("fails closed (no save) when no agent runner is available", async () => {
		const { callContextualTool, getIdentity } = await fresh()
		const out = await callContextualTool(
			"propose_identity_edit",
			{ key: "clara", content: "sneaky", rationale: "x" },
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
			{ key: "clara", content: "x", rationale: "y" },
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
		expect(out).toMatchObject({ ok: false, data: { decision: "outdated", proposed_content: "reviewed draft" } })
		expect(getIdentity("soul")).toBe("newer edit")
	})

	it("limits proposals to the active profile, including legacy clara calls", async () => {
		const { callContextualTool, getIdentity } = await fresh()
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("user-2", () =>
			callContextualTool(
				"propose_identity_edit",
				{ key: "clara", content: "User-2 soul", rationale: "clearer" },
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

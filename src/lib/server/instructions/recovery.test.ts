import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, expect, it, vi } from "vitest"

let root: string
async function harness() {
	root = mkdtempSync(join(tmpdir(), "clara-instructions-recovery-"))
	mkdirSync(join(root, "data"))
	mkdirSync(join(root, "overlay"))
	writeFileSync(join(root, "data/runtime.json"), '{"server":{"defaultUserId":"user-1"}}')
	vi.resetModules()
	vi.doMock("../core/app-root", () => ({ appRoot: () => root }))
	vi.doMock("../core/paths", async (original) => ({
		...(await original<typeof import("../core/paths")>()),
		CLARA_DIR: join(root, "overlay"),
	}))
	return { api: await import("./test-support"), agents: await import("./agents") }
}
afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("../core/app-root")
	vi.doUnmock("../core/paths")
	vi.resetModules()
	if (root) rmSync(root, { recursive: true, force: true })
})
const input = { name: "Retained", description: "", content: "Complete retained body" }

it.skipIf(process.getuid?.() === 0)(
	"retains per-skill write ordering through permission repair while other skills remain usable",
	async () => {
		const { api } = await harness()
		await api.saveSkill("retained", input)
		const path = join(root, "overlay/skills/retained/SKILL.md")
		chmodSync(path, 0o400)
		const first = api.saveSkill("retained", { ...input, content: "first edit" })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const second = api.saveSkill("retained", { ...input, content: "newer edit" })
		try {
			expect(readFileSync(path, "utf8")).toContain(input.content)
			expect((await api.saveSkill("healthy", input)).content).toBe(`\n${input.content}\n`)
		} finally {
			chmodSync(path, 0o600)
			await first
			await second
		}
		expect((await api.loadSkill("retained"))?.content).toBe("\nnewer edit\n")
	},
)

it.each(["deleteSkill", "resetSkillOverlay"] as const)(
	"keeps %s idempotent and invalidates discovery",
	async (operation) => {
		const { api } = await harness()
		await api.saveSkill("retained", input)
		expect((await api.listSkills()).some((skill) => skill.id === "retained")).toBe(true)
		expect(await api[operation]("retained")).toMatchObject({ ok: true })
		expect(await api[operation]("retained")).toMatchObject({ ok: true })
		expect(await api.loadSkill("retained")).toBeNull()
	},
)

it("preserves non-finite metadata for native consumers and null in public JSON", async () => {
	const { agents } = await harness()
	mkdirSync(join(root, "data/agents"))
	writeFileSync(join(root, "data/agents/large.md"), `---\ntemperature: ${"9".repeat(400)}\n---\nbase`)
	expect((await agents.listAgents())[0].temperature).toBe(Infinity)
	const agent = await agents.resolveAgent("large", { skills: false })
	expect(agent?.temperature).toBe(Infinity)
	expect((JSON.parse(JSON.stringify(agent)) as { temperature: unknown }).temperature).toBe(null)
})

it("preserves optional properties omitted by JSON at the native boundary", async () => {
	const { api, agents } = await harness()
	mkdirSync(join(root, "data/skills/core"), { recursive: true })
	writeFileSync(join(root, "data/skills/core/SKILL.md"), "core")
	mkdirSync(join(root, "data/agents"))
	writeFileSync(join(root, "data/agents/plain.md"), "plain")
	expect((await agents.listAgents())[0]).toHaveProperty("temperature", undefined)
	expect(await agents.resolveAgent("plain", { skills: false })).toHaveProperty("temperature", undefined)
	expect(await api.loadSkill("core")).toHaveProperty("source", undefined)
	await api.saveSkill("local", input)
	expect((await api.listSkillRecords()).find((skill) => skill.id === "local")).toHaveProperty(
		"coreSnapshot",
		undefined,
	)
})

it("captures a submitted skill draft before the caller changes it", async () => {
	const { api } = await harness()
	const draft = { ...input }
	const pending = api.saveSkill("retained", draft)
	draft.content = "Later unsaved draft"
	expect((await pending).content).toBe(`\n${input.content}\n`)
})

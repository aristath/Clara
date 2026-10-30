import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const roots: string[] = []

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("./skills")
	vi.doUnmock("../core/app-root")
	vi.unstubAllEnvs()
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("resolveAgent", () => {
	it("does not inject disabled skills into agent prompts", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-agent-root-"))
		roots.push(root)
		mkdirSync(join(root, "scripts"), { recursive: true })
		mkdirSync(join(root, "data", "agents"), { recursive: true })
		writeFileSync(join(root, "package.json"), '{"name":"clara"}')
		writeFileSync(
			join(root, "data", "llm-strings.json"),
			JSON.stringify({
				strings: {
					"agents.skill_block": "\n\n## Skill: {{skill_name}}\n\n{{content}}",
				},
			}),
		)
		writeFileSync(
			join(root, "data", "agents", "tester.md"),
			`---
name: "Tester"
skills:
  - active
  - disabled
---
Base prompt.
`,
		)
		vi.doMock("../core/app-root", () => ({ appRoot: () => root }))
		vi.doMock("./skills", () => ({
			loadSkill: vi.fn((id: string) =>
				Promise.resolve(
					id === "disabled"
						? {
								id,
								name: "Disabled",
								description: "disabled",
								content: "DISABLED CONTENT",
								disabled: true,
							}
						: {
								id,
								name: "Active",
								description: "active",
								content: "ACTIVE CONTENT",
							},
				),
			),
		}))

		const { resolveAgent } = await import("./agents")
		const agent = await resolveAgent("tester")

		expect(agent?.systemPrompt).toContain("ACTIVE CONTENT")
		expect(agent?.systemPrompt).not.toContain("DISABLED CONTENT")
		const { loadSkill } = await import("./skills")
		vi.mocked(loadSkill).mockClear()
		expect((await resolveAgent("tester", { skills: false }))?.systemPrompt.trim()).toBe("Base prompt.")
		expect(loadSkill).not.toHaveBeenCalled()
	})

	it("rejects non-string agent frontmatter fields", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-agent-root-"))
		roots.push(root)
		mkdirSync(join(root, "scripts"), { recursive: true })
		mkdirSync(join(root, "data", "agents"), { recursive: true })
		writeFileSync(join(root, "package.json"), '{"name":"clara"}')
		writeFileSync(
			join(root, "data", "agents", "bad.md"),
			`---
name: 42
---
Base prompt.
`,
		)
		vi.doMock("../core/app-root", () => ({ appRoot: () => root }))

		const { resolveAgent } = await import("./agents")

		await expect(resolveAgent("bad")).rejects.toThrow(/name must be a string/)
	})

	it("rejects non-string skill frontmatter fields", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-agent-root-"))
		roots.push(root)
		mkdirSync(join(root, "scripts"), { recursive: true })
		mkdirSync(join(root, "data", "skills", "bad"), { recursive: true })
		writeFileSync(join(root, "package.json"), '{"name":"clara"}')
		writeFileSync(
			join(root, "data", "skills", "bad", "SKILL.md"),
			`---
name: 42
description: broken
---
Skill body.
`,
		)
		vi.doMock("../core/app-root", () => ({ appRoot: () => root }))

		const { loadSkill } = await import("./skills")

		await expect(loadSkill("bad")).rejects.toThrow(/name must be a string/)
	})
})

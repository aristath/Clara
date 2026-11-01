import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const roots: string[] = []

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("../core/app-root")
	vi.doUnmock("../core/overlay")
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("resolveAgent", () => {
	it("does not inject disabled skills into agent prompts", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-agent-root-"))
		roots.push(root)
		mkdirSync(join(root, ".bin"))
		symlinkSync(resolve(".bin/instructions"), join(root, ".bin", "instructions"))
		mkdirSync(join(root, "scripts"), { recursive: true })
		symlinkSync(resolve("scripts/go-store-worker.mjs"), join(root, "scripts", "go-store-worker.mjs"))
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
		vi.doMock("../core/overlay", async (original) => ({
			...(await original<typeof import("../core/overlay")>()),
			OVERLAY_DIR: join(root, "overlay"),
		}))
		for (const id of ["active", "disabled"]) {
			mkdirSync(join(root, "data", "skills", id), { recursive: true })
			writeFileSync(
				join(root, "data", "skills", id, "SKILL.md"),
				`---\nname: ${id}\ndisabled: ${id === "disabled"}\n---\n${id === "disabled" ? "DISABLED CONTENT" : "ACTIVE CONTENT"}`,
			)
		}

		const { resolveAgent } = await import("./agents")
		const agent = await resolveAgent("tester")

		expect(agent?.systemPrompt).toContain("ACTIVE CONTENT")
		expect(agent?.systemPrompt).not.toContain("DISABLED CONTENT")
		expect((await resolveAgent("tester", { skills: false }))?.systemPrompt.trim()).toBe("Base prompt.")
	})

	it("rejects non-string agent frontmatter fields", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-agent-root-"))
		roots.push(root)
		mkdirSync(join(root, ".bin"))
		symlinkSync(resolve(".bin/instructions"), join(root, ".bin", "instructions"))
		mkdirSync(join(root, "scripts"), { recursive: true })
		symlinkSync(resolve("scripts/go-store-worker.mjs"), join(root, "scripts", "go-store-worker.mjs"))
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
		vi.doMock("../core/overlay", async (original) => ({
			...(await original<typeof import("../core/overlay")>()),
			OVERLAY_DIR: join(root, "overlay"),
		}))

		const { resolveAgent } = await import("./agents")

		await expect(resolveAgent("bad")).rejects.toThrow(/name must be a string/)
	})

	it("rejects non-string skill frontmatter fields", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-agent-root-"))
		roots.push(root)
		mkdirSync(join(root, ".bin"))
		symlinkSync(resolve(".bin/instructions"), join(root, ".bin", "instructions"))
		mkdirSync(join(root, "scripts"), { recursive: true })
		symlinkSync(resolve("scripts/go-store-worker.mjs"), join(root, "scripts", "go-store-worker.mjs"))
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
		vi.doMock("../core/overlay", async (original) => ({
			...(await original<typeof import("../core/overlay")>()),
			OVERLAY_DIR: join(root, "overlay"),
		}))

		const { loadSkill } = await import("./skills")

		await expect(loadSkill("bad")).rejects.toThrow(/name must be a string/)
	})
})

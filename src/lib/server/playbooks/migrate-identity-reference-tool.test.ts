import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { afterEach, expect, it } from "vitest"
const roots: string[] = []
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it.each(["call_slm", "call_subconcious"])(
	"migrates only the known %s reference call, preserving custom code and its original backup",
	(name) => {
		const root = mkdtempSync(join(tmpdir(), "identity-reference-migration-"))
		roots.push(root)
		const path = join(root, "playbooks", "identity-seeds", "playbook.js")
		mkdirSync(join(path, ".."), { recursive: true })
		const before = `// Custom code stays\nconst result = await toolResult("${name}", { prompt: prepared.prompt, temperature: 0, thinking: false, max_tokens: 512, })\n// Another custom line\n`
		writeFileSync(path, before)
		const run = (...args: string[]) =>
			spawnSync(
				process.execPath,
				[resolve("scripts/migrate-identity-reference-tool.mjs"), "--root", root, ...args],
				{ encoding: "utf8" },
			)
		expect(run().stdout).toContain("would-migrate")
		expect(readFileSync(path, "utf8")).toBe(before)
		expect(run("--apply").status).toBe(0)
		expect(readFileSync(path, "utf8")).toBe(
			'// Custom code stays\nconst result = await toolResult("select_identity_references", { prompt: prepared.prompt })\n// Another custom line\n',
		)
		expect(
			readFileSync(join(root, "shared/private-thinking-migration-backups/identity-seeds-playbook.js"), "utf8"),
		).toBe(before)
		expect(run("--apply").stdout).toContain("not-needed")
	},
)
it("refuses to guess how to convert a customized mechanical call", () => {
	const root = mkdtempSync(join(tmpdir(), "identity-reference-custom-"))
	roots.push(root)
	const path = join(root, "playbooks", "identity-seeds", "playbook.js")
	mkdirSync(join(path, ".."), { recursive: true })
	const before = 'await toolResult("call_subconcious", { prompt: customPrompt })'
	writeFileSync(path, before)
	const result = spawnSync(
		process.execPath,
		[resolve("scripts/migrate-identity-reference-tool.mjs"), "--root", root, "--apply"],
		{ encoding: "utf8" },
	)
	expect(result.status).not.toBe(0)
	expect(readFileSync(path, "utf8")).toBe(before)
})

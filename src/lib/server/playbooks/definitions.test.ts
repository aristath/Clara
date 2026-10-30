import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import {
	createPlaybook,
	deletePlaybook,
	getPlaybook,
	getPlaybookByName,
	getPlaybookEntry,
	lintPlaybook,
	listPlaybooks,
	listPlaybookEntries,
	serializePlaybook,
} from "./definitions"
import { writeFolderPlaybookFile } from "./folder-files"
const roots: string[] = []
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "clara-definition-test-"))
	roots.push(root)
	const options = { corePlaybookDir: join(root, "core"), userPlaybookDir: join(root, "user") }
	mkdirSync(options.corePlaybookDir)
	mkdirSync(options.userPlaybookDir)
	return options
}
function folder(root: string, id: string, meta: unknown) {
	const dir = join(root, id)
	mkdirSync(dir)
	writeFileSync(join(dir, "playbook.js"), "await run('prompt.md');\n")
	writeFileSync(join(dir, "prompt.md"), "Be helpful.\n")
	writeFileSync(join(dir, "playbook.json"), JSON.stringify(meta))
	return dir
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it("creates disabled folder playbooks with unique IDs and editable files", () => {
	const options = fixture()
	const first = createPlaybook("New Playbook", options)
	const second = createPlaybook("New Playbook", options)
	expect(first).toMatchObject({
		id: "new-playbook",
		name: "New Playbook",
		enabled: false,
		schedule: null,
		steps: [{ type: "orchestrator", file: "playbook.js" }],
	})
	expect(second.id).toBe("new-playbook-2")
	expect(readFileSync(join(options.userPlaybookDir, first.id, "playbook.js"), "utf8")).toContain("//")
	expect(JSON.parse(readFileSync(join(options.userPlaybookDir, first.id, "playbook.json"), "utf8"))).toMatchObject({
		name: "New Playbook",
		enabled: false,
	})
	expect(lintPlaybook(first.id, options)).toEqual({ ok: true, errors: [], warnings: [] })
})
it("chooses a free ID without replacing working directories or other files", () => {
	const options = fixture()
	mkdirSync(join(options.userPlaybookDir, "artifacts"))
	writeFileSync(join(options.userPlaybookDir, "artifacts", "keep.txt"), "Working data")
	writeFileSync(join(options.corePlaybookDir, "artifacts-2"), "Bundled file")
	mkdirSync(join(options.userPlaybookDir, "artifacts-3"))
	const created = createPlaybook("Artifacts", options)
	expect(created.id).toBe("artifacts-4")
	expect(readFileSync(join(options.userPlaybookDir, "artifacts", "keep.txt"), "utf8")).toBe("Working data")
	expect(readFileSync(join(options.corePlaybookDir, "artifacts-2"), "utf8")).toBe("Bundled file")
})
it("keeps interrupted creation and copy folders out of discovery", () => {
	const options = fixture()
	folder(options.corePlaybookDir, "healthy", { name: "Healthy" })
	folder(options.userPlaybookDir, ".healthy.tmp-copy", { name: "Unpublished copy" })
	const incomplete = join(options.userPlaybookDir, ".new-playbook.tmp-create")
	mkdirSync(incomplete)
	writeFileSync(join(incomplete, "playbook.js"), "// Unpublished creation\n")
	expect(listPlaybookEntries(options).map((p) => p.id)).toEqual(["healthy"])
	expect(getPlaybookEntry(".healthy.tmp-copy", options)).toBeNull()
	expect(createPlaybook("New Playbook", options).id).toBe("new-playbook")
})
it("loads bundled folders, applies user overrides, and preserves prompt Markdown files", () => {
	const options = fixture()
	const core = folder(options.corePlaybookDir, "demo", { name: "Bundled", enabled: true })
	folder(options.userPlaybookDir, "demo", { name: "Custom" })
	folder(options.corePlaybookDir, "other", { name: "Other" })
	writeFileSync(join(options.corePlaybookDir, "retired.md"), "---\nname: Old\n---\n")
	expect(listPlaybooks(options).map((p) => p.name)).toEqual(["Custom", "Other"])
	expect(getPlaybookByName(" CUSTOM ", options)?.id).toBe("demo")
	expect(getPlaybookEntry("retired", options)).toBeNull()
	expect(readFileSync(join(core, "prompt.md"), "utf8")).toBe("Be helpful.\n")
})
it("isolates malformed metadata and keeps broken folders repairable", () => {
	const options = fixture()
	folder(options.corePlaybookDir, "healthy", { name: "Healthy" })
	folder(options.userPlaybookDir, "broken", { runAs: "wrong" })
	expect(listPlaybooks(options).map((p) => p.id)).toEqual(["healthy"])
	expect(getPlaybookEntry("broken", options)).toMatchObject({
		invalid: true,
		source: "user",
		playbookDir: join(options.userPlaybookDir, "broken"),
	})
	expect(lintPlaybook("broken", options)?.ok).toBe(false)
	expect(serializePlaybook(getPlaybookEntry("broken", options)!)).not.toHaveProperty("playbookDir")
	writeFolderPlaybookFile("broken", "playbook.json", '{"name":"Repaired"}', options)
	expect(getPlaybook("broken", options)?.name).toBe("Repaired")
})
it("editing a bundled orchestrator copies every file; deleting the override reveals the original", () => {
	const options = fixture()
	const core = folder(options.corePlaybookDir, "demo", { name: "Demo" })
	expect(() => deletePlaybook("demo", options)).toThrow(/core/)
	writeFolderPlaybookFile("demo", "playbook.js", "// changed\n", options)
	expect(existsSync(join(options.userPlaybookDir, "demo/prompt.md"))).toBe(true)
	expect(readFileSync(join(core, "playbook.js"), "utf8")).toContain("await run")
	expect(deletePlaybook("demo", options)).toBe(true)
	expect(getPlaybook("demo", options)?.playbookDir).toBe(core)
	expect(deletePlaybook("missing", options)).toBe(false)
})
it("strips server paths while preserving an explicit execution workspace", () => {
	const options = fixture()
	folder(options.corePlaybookDir, "default", { name: "Default" })
	folder(options.corePlaybookDir, "explicit", { name: "Explicit", cwd: "@/work" })
	const rows = listPlaybookEntries(options).map(serializePlaybook)
	expect(rows[0]).not.toHaveProperty("playbookDir")
	expect(rows[0]).not.toHaveProperty("cwd")
	expect(rows[1].cwd).toBe("@/work")
})

import { afterEach, describe, expect, it } from "vitest"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { migrateLegacyPlaybooks } from "./migration"
const roots: string[] = []
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "clara-playbook-migration-"))
	roots.push(root)
	return root
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
describe("legacy playbook definitions", () => {
	it("moves old definitions, metadata, artifacts, and checkpoints and can be called again", () => {
		const root = fixture(),
			old = join(root, "tasks"),
			current = join(root, "playbooks")
		mkdirSync(join(old, "demo"), { recursive: true })
		mkdirSync(join(old, "artifacts/demo/.work"), { recursive: true })
		writeFileSync(join(old, "demo/task.js"), "console.log(task.id)")
		writeFileSync(join(old, "demo/task.json"), '{"name":"Demo"}')
		writeFileSync(join(old, "artifacts/demo/.work/orchestrator.run.json"), '{"call:0":"completed"}')
		migrateLegacyPlaybooks(current)
		migrateLegacyPlaybooks(current)
		expect(lstatSync(old).isSymbolicLink()).toBe(true)
		expect(readFileSync(join(old, "artifacts/demo/.work/orchestrator.run.json"), "utf8")).toBe(
			'{"call:0":"completed"}',
		)
		expect(readFileSync(join(current, "demo/playbook.js"), "utf8")).toBe("console.log(task.id)")
		expect(readFileSync(join(current, "demo/playbook.json"), "utf8")).toBe('{"name":"Demo"}')
		expect(readFileSync(join(current, "artifacts/demo/.work/orchestrator.run.json"), "utf8")).toBe(
			'{"call:0":"completed"}',
		)
	})
	it("preserves both definitions when old and new IDs conflict", () => {
		const root = fixture()
		mkdirSync(join(root, "tasks/demo"), { recursive: true })
		mkdirSync(join(root, "playbooks/demo"), { recursive: true })
		writeFileSync(join(root, "tasks/demo/task.js"), "old")
		writeFileSync(join(root, "playbooks/demo/playbook.js"), "new")
		expect(() => migrateLegacyPlaybooks(join(root, "playbooks"))).toThrow(/already exists/)
		expect(readFileSync(join(root, "tasks/demo/task.js"), "utf8")).toBe("old")
		expect(readFileSync(join(root, "playbooks/demo/playbook.js"), "utf8")).toBe("new")
	})
})

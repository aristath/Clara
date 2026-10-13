import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { folderToTaskDefinition } from "./loader"

const tempDirs: string[] = []
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function taskFolder(json?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "clara-loader-"))
	tempDirs.push(dir)
	writeFileSync(join(dir, "task.js"), "// noop")
	if (json !== undefined) writeFileSync(join(dir, "task.json"), json)
	return dir
}

describe("folderToTaskDefinition", () => {
	it("maps schedulePolicy (staleAfterSeconds/runWhen/priority) from task.json", () => {
		const dir = taskFolder(
			JSON.stringify({ name: "X", schedulePolicy: { staleAfterSeconds: 3900, runWhen: "idle", priority: 2 } }),
		)
		const def = folderToTaskDefinition(dir, "x")
		expect(def.schedulePolicy).toEqual({ staleAfterSeconds: 3900, runWhen: "idle", priority: 2 })
	})

	it("drops invalid schedulePolicy fields, omitting it when nothing valid remains", () => {
		const dir = taskFolder(JSON.stringify({ schedulePolicy: { staleAfterSeconds: "nope", runWhen: "whenever" } }))
		const def = folderToTaskDefinition(dir, "x")
		expect(def.schedulePolicy).toBeUndefined()
	})

	it("sets the orchestrator step timeout from task.json", () => {
		const dir = taskFolder(JSON.stringify({ timeout: 1800 }))
		const def = folderToTaskDefinition(dir, "x")
		expect(def.steps[0]).toMatchObject({ type: "orchestrator", file: "task.js", timeout: 1800 })
	})

	it("omits schedulePolicy when absent and defaults enabled=false / schedule=null", () => {
		const dir = taskFolder(JSON.stringify({ name: "X" }))
		const def = folderToTaskDefinition(dir, "x")
		expect(def.schedulePolicy).toBeUndefined()
		expect(def.enabled).toBe(false)
		expect(def.schedule).toBeNull()
		expect(def.taskDir).toBe(dir)
	})
})

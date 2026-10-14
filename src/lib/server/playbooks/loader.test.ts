import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { folderToPlaybookDefinition } from "./loader"

const tempDirs: string[] = []
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function playbookFolder(json?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "clara-loader-"))
	tempDirs.push(dir)
	writeFileSync(join(dir, "playbook.js"), "// noop")
	if (json !== undefined) writeFileSync(join(dir, "playbook.json"), json)
	return dir
}

describe("folderToPlaybookDefinition", () => {
	it("loads caller context and rejects arbitrary execution identities", () => {
		expect(folderToPlaybookDefinition(playbookFolder('{"runAs":"caller"}'), "x").runAs).toBe("caller")
		expect(() => folderToPlaybookDefinition(playbookFolder('{"runAs":"user-1"}'), "x")).toThrow(/runAs/)
	})
	it("maps schedulePolicy (staleAfterSeconds/runWhen/priority) from playbook.json", () => {
		const dir = playbookFolder(
			JSON.stringify({ name: "X", schedulePolicy: { staleAfterSeconds: 3900, runWhen: "idle", priority: 2 } }),
		)
		const def = folderToPlaybookDefinition(dir, "x")
		expect(def.schedulePolicy).toEqual({ staleAfterSeconds: 3900, runWhen: "idle", priority: 2 })
	})

	it("drops invalid schedulePolicy fields, omitting it when nothing valid remains", () => {
		const dir = playbookFolder(
			JSON.stringify({ schedulePolicy: { staleAfterSeconds: "nope", runWhen: "whenever" } }),
		)
		const def = folderToPlaybookDefinition(dir, "x")
		expect(def.schedulePolicy).toBeUndefined()
	})

	it("sets the orchestrator step timeout from playbook.json", () => {
		const dir = playbookFolder(JSON.stringify({ timeout: 1800 }))
		const def = folderToPlaybookDefinition(dir, "x")
		expect(def.steps[0]).toMatchObject({ type: "orchestrator", file: "playbook.js", timeout: 1800 })
	})

	it("omits schedulePolicy when absent and defaults enabled=false / schedule=null", () => {
		const dir = playbookFolder(JSON.stringify({ name: "X" }))
		const def = folderToPlaybookDefinition(dir, "x")
		expect(def.schedulePolicy).toBeUndefined()
		expect(def.enabled).toBe(false)
		expect(def.schedule).toBeNull()
		expect(def.playbookDir).toBe(dir)
	})
})

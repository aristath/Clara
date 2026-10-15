import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach } from "vitest"
import { ToolJobStore, type JobRecord } from "./store"
import { closeJobFiles } from "./files"

const roots: string[] = []
export function testJobStore(path = ":memory:"): ToolJobStore {
	const root = path === ":memory:" ? mkdtempSync(join(tmpdir(), "clara-test-jobs-")) : path + ".files"
	roots.push(root)
	return new ToolJobStore(root)
}
export function patchJob(store: ToolJobStore, id: string, patch: Partial<JobRecord>): void {
	const row = store.files.get(id)!
	store.files.commit({ ...row, ...patch, revision: row.revision + 1 })
}
export function corruptJobPayloads(store: ToolJobStore, id: string, names = ["args", "result"]): void {
	for (const name of names)
		for (const suffix of ["", ".bak"])
			writeFileSync(join(store.files.directory(id), name + ".json" + suffix), "not JSON")
}
afterEach(() => {
	for (const root of roots.splice(0)) {
		closeJobFiles(root)
		rmSync(root, { recursive: true, force: true })
	}
})

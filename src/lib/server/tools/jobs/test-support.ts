import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterEach } from "vitest"
import { ToolJobStore, type JobRecord, type ToolJob } from "./store"
import { closeJobFiles } from "./files"
import { FileChatStore } from "../../chat/file-store"
import { fixtureSession } from "../../chat/file-test-support"
import { updateDocument } from "../../chat/document"

const roots: string[] = []
interface JobStoreSnapshot {
	jobs: ToolJob[]
	checkpoints: Record<string, { meta: unknown; result: unknown }[]>
}
/** Inspect durable jobs in a new Node process, without the parent's job or conversation caches. */
export function readJobStoreInFreshProcess(root: string): JobStoreSnapshot {
	const module = pathToFileURL(join(process.cwd(), "src/lib/server/tools/jobs/store.ts")).href
	const source = `
import os from "node:os"
import {syncBuiltinESMExports} from "node:module"
os.homedir=()=>${JSON.stringify(homedir())};syncBuiltinESMExports()
const { ToolJobStore } = await import(${JSON.stringify(module)})
const store = new ToolJobStore(process.argv[1])
const jobs = store.list()
const checkpoints = Object.fromEntries(jobs.map(job => [job.id,
 store.files.iterationIds(job.id).map(index => ({
  meta: store.readCheckpoint(job.id, 'iterations/' + index + '/meta.json'),
  result: store.readCheckpoint(job.id, 'iterations/' + index + '/result.json')
 }))
]))
console.log(JSON.stringify({jobs, checkpoints}))
`
	const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, root], {
		encoding: "utf8",
		timeout: 10000,
	})
	if (result.error) throw result.error
	if (result.status !== 0) throw new Error(`Fresh job-store process failed: ${result.stderr}`)
	return JSON.parse(result.stdout) as JobStoreSnapshot
}

export function testJobStore(path = ":memory:"): ToolJobStore {
	const root = path === ":memory:" ? mkdtempSync(join(tmpdir(), "clara-test-jobs-")) : path + ".files"
	roots.push(root)
	const files = new FileChatStore(join(root, "chats"), "user-1")
	if (!files.read("chat")) {
		fixtureSession(files, "chat")
		files.appendMessage("chat", "assistant", "A test action.")
	}
	return new ToolJobStore(join(root, "actions"))
}
export function patchJob(store: ToolJobStore, id: string, patch: Partial<JobRecord>): void {
	const row = store.files.get(id)!
	store.files.commit({ ...row, ...patch, revision: row.revision + 1 })
}
export function corruptJobPayloads(store: ToolJobStore, id: string, names = ["args", "result"]): void {
	updateDocument(store.files.chats, "chat", (chat) => {
		for (const items of [chat.actions ?? {}, ...chat.messages.map((message) => message.actions ?? {})]) {
			const action = items[id]
			if (action) for (const name of names) delete action.payloads[name + ".json"]
		}
	})
}
afterEach(() => {
	for (const root of roots.splice(0)) {
		closeJobFiles(join(root, "actions"))
		rmSync(root, { recursive: true, force: true })
	}
})

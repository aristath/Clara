import Database from "better-sqlite3"
import { copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../../files/atomic.ts"
import { mapWorkItem, mapPlaybookRun, mapPlaybookRunStep, mapPlaybookRunEvent } from "../../core/app-store/mappers.ts"
import type {
	WorkItemRow,
	PlaybookRunRow,
	PlaybookRunStepRow,
	PlaybookRunEventRow,
} from "../../core/app-store/types.ts"
import {
	digest,
	envelope,
	queuePath,
	runPath,
	stepPath,
	eventPath,
	readJson,
	readCopies,
	writeCopies,
	type RecordCopy,
} from "./records.ts"

/** Copy database + WAL with stable signatures before SQLite ever opens the private copy. */
export function readPlaybookMigrationSource(root: string) {
	assertRealDirectory(root)
	const temporary = mkdtempSync(join(tmpdir(), "clara-playbook-migration-"))
	let db: InstanceType<typeof Database> | undefined
	try {
		const names = ["app.sqlite", "app.sqlite-wal"]
		const signature = (path: string) => {
			const stat = lstatSync(path, { throwIfNoEntry: false })
			if (!stat) return null
			if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Migration source must be regular files")
			return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
		}
		const before = names.map((name) => signature(join(root, name)))
		if (!before[0]) throw new Error("Missing app.sqlite migration source")
		for (let i = 0; i < names.length; i++)
			if (before[i]) copyFileSync(join(root, names[i]), join(temporary, names[i]))
		if (names.some((name, i) => signature(join(root, name)) !== before[i]))
			throw new Error("Source changed during snapshot; stop writers and retry")
		db = new Database(join(temporary, "app.sqlite"), { readonly: true, fileMustExist: true })
		db.pragma("query_only=ON")
		const sql = db
		return sql.transaction(() => {
			const has = (name: string) =>
				Boolean(sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
			for (const table of ["work_queue", "playbook_runs", "playbook_run_steps", "playbook_run_events"])
				if (!has(table)) throw new Error(`Missing source table: ${table}`)
			const work = (
				sql
					.prepare("SELECT rowid AS insertion_order,* FROM work_queue ORDER BY rowid")
					.all() as (WorkItemRow & { insertion_order: number })[]
			).map((row) => ({ ...mapWorkItem(row), order: row.insertion_order }))
			const runs = (
				sql
					.prepare("SELECT rowid AS insertion_order,* FROM playbook_runs ORDER BY rowid")
					.all() as (PlaybookRunRow & { insertion_order: number })[]
			).map((row) => ({ ...mapPlaybookRun(row), order: row.insertion_order }))
			const steps = (
				sql.prepare("SELECT * FROM playbook_run_steps ORDER BY run_id,step_id").all() as PlaybookRunStepRow[]
			).map(mapPlaybookRunStep)
			const events = (
				sql.prepare("SELECT * FROM playbook_run_events ORDER BY created_at,id").all() as PlaybookRunEventRow[]
			).map(mapPlaybookRunEvent)
			const highWater = has("sqlite_sequence")
				? ((
						sql.prepare("SELECT seq FROM sqlite_sequence WHERE name='playbook_run_events'").get() as
							| { seq: number }
							| undefined
					)?.seq ?? 0)
				: 0
			const warnings: string[] = []
			const runIds = new Set(runs.map((run) => run.id)),
				workIds = new Set(work.map((item) => item.id)),
				stepKeys = new Set(steps.map((step) => JSON.stringify([step.runId, step.stepId])))
			for (const step of steps)
				if (!runIds.has(step.runId))
					throw new Error(
						`Orphan checkpoint ${step.runId}/${step.stepId}; source retained for reconciliation`,
					)
			for (const event of events) {
				if (!runIds.has(event.runId))
					throw new Error(`Orphan execution event ${event.id}; source retained for reconciliation`)
				if (
					!Number.isSafeInteger(event.id) ||
					event.id < 1 ||
					!Number.isSafeInteger(event.createdAt) ||
					event.createdAt < 0
				)
					throw new Error("Invalid source execution event ID/time")
			}
			for (const run of runs)
				if (run.workItemId && !workIds.has(run.workItemId))
					warnings.push(`Run ${run.id} references absent historical work item ${run.workItemId}`)
			const outputs = new Map<string, { eventId: number; output: string }>()
			for (const event of events) {
				const output = (event.payload as { output?: unknown } | null)?.output
				if (event.eventType === "node:complete" && event.stepId && typeof output === "string") {
					const stepKey = JSON.stringify([event.runId, event.stepId])
					if (stepKeys.has(stepKey)) outputs.set(stepKey, { eventId: event.id, output })
					else warnings.push(`Completion event ${event.id} has no checkpoint; complete event retained`)
				}
			}
			for (const step of steps)
				if (step.status === "succeeded" && !outputs.has(JSON.stringify([step.runId, step.stepId])))
					warnings.push(
						`Succeeded step ${step.runId}/${step.stepId} lacks durable string output; automatic resume must refuse it`,
					)
			return {
				work,
				runs,
				steps,
				events,
				outputs: [...outputs],
				warnings,
				nextOrder:
					Math.max(
						work.reduce((n, item) => Math.max(n, item.order), 0),
						runs.reduce((n, run) => Math.max(n, run.order), 0),
					) + 1,
				nextEventId: events.reduce((n, event) => Math.max(n, event.id), highWater) + 1,
			}
		})()
	} finally {
		db?.close()
		rmSync(temporary, { recursive: true, force: true })
	}
}
function inventory(directory: string, prefix = ""): string[] {
	if (!existsSync(directory)) return []
	assertRealDirectory(directory)
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name),
			relative = prefix + name,
			stat = lstatSync(path)
		if (stat.isSymbolicLink()) throw new Error("Migration destination must not contain symlinks")
		if (stat.isDirectory()) return inventory(path, relative + "/")
		if (!stat.isFile()) throw new Error("Migration destination must contain regular files")
		return [relative]
	})
}
export function migrationPlan(root: string) {
	const source = readPlaybookMigrationSource(root),
		files = new Map<string, RecordCopy>()
	const add = (path: string, value: unknown) => files.set(path, envelope(value, 0))
	for (const item of source.work) {
		const { inputs, ...meta } = item
		add(`${queuePath(item.id)}/inputs.json`, inputs)
		add(`${queuePath(item.id)}/meta.json`, meta)
	}
	for (const run of source.runs) {
		const { inputs, outputArtifacts, ...meta } = run
		add(`${runPath(run.id)}/inputs.json`, inputs)
		add(`${runPath(run.id)}/artifacts.json`, outputArtifacts)
		add(`${runPath(run.id)}/meta.json`, meta)
	}
	for (const step of source.steps) {
		const { inputArtifacts, outputArtifacts, ...meta } = step
		add(`${stepPath(step.runId, step.stepId)}/artifacts.json`, { inputArtifacts, outputArtifacts })
		add(`${stepPath(step.runId, step.stepId)}/meta.json`, meta)
	}
	for (const event of source.events) {
		add(eventPath(event.runId, event.createdAt, event.id), event)
		if (
			event.eventType === "node:complete" &&
			typeof (event.payload as { output?: unknown } | null)?.output === "string"
		)
			add(`${runPath(event.runId)}/last-output.json`, { path: eventPath(event.runId, event.createdAt, event.id) })
	}
	for (const [stepKey, output] of source.outputs) {
		const [runId, stepId] = JSON.parse(stepKey) as [string, string]
		add(`${stepPath(runId, stepId)}/output.json`, output)
	}
	const fingerprint = digest(JSON.stringify(source))
	add("state.json", {
		nextOrder: source.nextOrder,
		nextEventId: source.nextEventId,
		nextRevision: 1,
		migrationFingerprint: fingerprint,
	})
	return { source, files, fingerprint }
}
export function migratePlaybookRuntime(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const { source, files, fingerprint } = migrationPlan(root),
		directory = join(root, "playbook-runtime")
	// Preflight the entire destination before publishing anything. Never overwrite newer or conflicting state.
	for (const path of inventory(directory)) {
		if (path.endsWith(".tmp") || path.endsWith(".damaged")) continue
		if (path === "writer.json") throw new Error("Stop the playbook runtime writer before migration")
		if (path === "initialized") {
			if (readFileSync(join(directory, path), "utf8") !== "initialized\n")
				throw new Error("Invalid migration completion guard")
			continue
		}
		const expected = files.get(path.replace(/\.bak$/, ""))
		if (!expected || !isDeepStrictEqual(readJson(join(directory, path)), expected))
			throw new Error(`Conflicting or newer playbook destination: ${path}`)
	}
	const verify = () => {
		for (const [path, expected] of files)
			for (const suffix of ["", ".bak"]) {
				const target = join(directory, path + suffix)
				if (!isDeepStrictEqual(readJson(target), expected))
					throw new Error(`Playbook verification mismatch: ${path + suffix}`)
				if ((lstatSync(target).mode & 0o777) !== 0o600) throw new Error("Playbook files must be private")
			}
		for (const dir of ["queue", "runs", "pending"]) {
			assertRealDirectory(join(directory, dir))
			if (!lstatSync(join(directory, dir), { throwIfNoEntry: false })?.isDirectory())
				throw new Error(`Missing playbook ${dir} inventory`)
		}
	}
	if (options.verify) {
		verify()
		if (readFileSync(join(directory, "initialized"), "utf8") !== "initialized\n")
			throw new Error("Incomplete playbook migration")
	} else if (!options.dryRun) {
		for (const dir of ["queue", "runs", "pending"])
			mkdirSync(join(directory, dir), { recursive: true, mode: 0o700 })
		for (const [path, expected] of files) writeCopies(join(directory, path), expected)
		verify()
		writeAtomicFile(join(directory, "initialized"), "initialized\n")
		// Also exercise redundant-copy integrity before marking this command successful.
		readCopies(join(directory, "state.json"))
	}
	return {
		mode: options.verify ? "verify" : options.dryRun ? "dry-run" : "migrate",
		queueItems: source.work.length,
		runs: source.runs.length,
		steps: source.steps.length,
		events: source.events.length,
		savedOutputs: source.outputs.length,
		nextOrder: source.nextOrder,
		nextEventId: source.nextEventId,
		fingerprint,
		warnings: source.warnings,
	}
}

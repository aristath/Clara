import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, mkdtempSync, copyFileSync, rmSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../../files/atomic.ts"
import { parseJob, parseAllocation, parsePayload, readJobJson, writeJobJson, type Payload } from "./records.ts"
import { jobRelativePath } from "./files.ts"
import { jobSummary } from "./store.ts"
import type { JobRecord, JobAllocation, ToolJob, FailureRecord } from "./model.ts"
import type { ComicRecord } from "../comic-strips/store.ts"
import type { Iteration } from "../workflows/store.ts"
interface MigratedJob {
	meta: JobRecord
	payloads: Record<string, Payload>
}
interface Source {
	jobs: MigratedJob[]
	nextOrder: number
	nextEventId: number
}

/** Copy the database and WAL before opening SQLite; originals are never opened or changed. */
export function readJobMigrationSource(directory: string): Source {
	assertRealDirectory(directory)
	const source = join(directory, ".state.sqlite")
	if (!existsSync(source)) {
		if (existsSync(join(directory, ".sessions.sqlite")))
			throw new Error("Chat migration is required before tool job migration")
		return { jobs: [], nextOrder: 1, nextEventId: 1 }
	}
	const temporary = mkdtempSync(join(tmpdir(), "clara-job-migration-"))
	let db: InstanceType<typeof Database> | undefined
	try {
		const signature = (path: string) => {
			const stat = lstatSync(path, { throwIfNoEntry: false })
			if (!stat) return null
			if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Job migration sources must be regular files")
			return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
		}
		const names = [".state.sqlite", ".state.sqlite-wal"],
			before = names.map((name) => signature(join(directory, name)))
		for (let i = 0; i < names.length; i++)
			if (before[i]) copyFileSync(join(directory, names[i]), join(temporary, names[i]))
		if (names.some((name, i) => signature(join(directory, name)) !== before[i]))
			throw new Error("Job migration source changed; stop writers and retry")
		db = new Database(join(temporary, ".state.sqlite"), { readonly: true, fileMustExist: true })
		db.pragma("query_only=ON")
		const sql = db
		return sql.transaction(() => {
			const table = (name: string) =>
				Boolean(sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
			const jobs: MigratedJob[] = table("tool_jobs")
				? (
						sql.prepare("SELECT rowid AS insertion_order,* FROM tool_jobs ORDER BY rowid").all() as Record<
							string,
							unknown
						>[]
					).map((row) => {
						const args = JSON.parse(String(row.args)) as ToolJob["args"],
							result =
								row.result === null ? null : (JSON.parse(row.result as string) as ToolJob["result"])
						const meta = parseJob({
							id: row.id,
							callKey: row.call_key,
							callId: row.call_id,
							name: row.name,
							mode: row.mode,
							owner: JSON.parse(String(row.owner)) as unknown,
							resources: JSON.parse(String(row.resources)) as unknown,
							dependencies: JSON.parse(String(row.dependencies)) as unknown,
							status: row.status,
							external: JSON.parse(String(row.external)) as unknown,
							createdAt: row.created_at,
							updatedAt: row.updated_at,
							deliveredAt: row.delivered_at,
							cancelRequested: row.cancel_requested === 1,
							revision: 0,
							order: row.insertion_order,
							resultRevision: result === null ? null : 0,
							summary: jobSummary(args, result),
							event: null,
						})
						const payloads: Record<string, Payload> = { "args.json": { revision: 0, value: args } }
						if (result !== null) payloads["result.json"] = { revision: 0, value: result }
						return { meta, payloads }
					})
				: []
			const byId = new Map(jobs.map((job) => [job.meta.id, job]))
			if (table("tool_job_failures"))
				for (const row of sql.prepare("SELECT * FROM tool_job_failures ORDER BY id").all() as Record<
					string,
					unknown
				>[]) {
					const job = byId.get(String(row.job_id))
					if (!job)
						throw new Error(
							`Orphan tool job delivery event ${String(row.id)}; source retained for reconciliation`,
						)
					if (job.meta.event) throw new Error(`Duplicate delivery events for job ${job.meta.id}`)
					job.meta.event = {
						id: row.id,
						jobId: row.job_id,
						sessionId: row.session_id,
						runId: row.run_id,
						kind: row.kind ?? "failure",
						status: row.status,
						createdAt: row.created_at,
						attempts: row.attempts ?? 0,
						nextAttemptAt: row.next_attempt_at ?? 0,
					} as FailureRecord
					parseJob(job.meta)
				}
			if (table("comic_strips"))
				for (const row of sql.prepare("SELECT * FROM comic_strips ORDER BY rowid").all() as Record<
					string,
					unknown
				>[]) {
					const job = byId.get(String(row.id))
					if (!job)
						throw new Error(`Orphan comic checkpoint ${String(row.id)}; source retained for reconciliation`)
					const record = JSON.parse(String(row.record)) as ComicRecord
					if (record.id !== job.meta.id || !Array.isArray(record.scenes))
						throw new Error("Invalid comic checkpoint identity")
					job.meta.comicTimestamps = { createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) }
					job.payloads["comic.json"] = { revision: 0, value: record }
					job.meta.summary.comic = {
						phase: record.phase,
						current_scene: record.current_scene,
						total_scenes: record.scenes.length,
						accepted_scenes: Object.values(record.reviews ?? {}).filter((review) => review.accepted).length,
						failure_reason: record.error?.slice(0, 1000) ?? null,
					}
				}
			if (table("workflow_iterations"))
				for (const row of sql
					.prepare("SELECT * FROM workflow_iterations ORDER BY job_id,iteration")
					.all() as Record<string, unknown>[]) {
					const job = byId.get(String(row.job_id))
					if (!job)
						throw new Error(
							`Orphan workflow checkpoint ${String(row.job_id)}; source retained for reconciliation`,
						)
					const index = Number(row.iteration)
					if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid workflow iteration number")
					const result =
						row.result === null ? null : (JSON.parse(row.result as string) as Iteration["result"])
					const preview =
						result && (row.result as string).length > 512
							? {
									ok: result.ok,
									text: result.text.slice(0, 64),
									data: { output_omitted: true, result_id: `loop:${job.meta.id}:${index}:result` },
								}
							: result
					job.payloads[`iterations/${index}/meta.json`] = {
						revision: 0,
						value: {
							index,
							status: row.status,
							childId: row.child_id,
							sessionId: row.session_id,
							queueId: row.queue_id,
							updatedAt: row.updated_at,
							hasResult: result !== null,
							resultPreview: preview,
						},
					}
					if (result !== null)
						job.payloads[`iterations/${index}/result.json`] = { revision: 0, value: result }
				}
			const maxOrder = jobs.reduce((maximum, job) => Math.max(maximum, job.meta.order), 0)
			const sequence = table("sqlite_sequence")
				? ((
						sql.prepare("SELECT seq FROM sqlite_sequence WHERE name='tool_job_failures'").get() as
							| { seq: number }
							| undefined
					)?.seq ?? 0)
				: 0
			for (const job of jobs) {
				job.meta = JSON.parse(JSON.stringify(job.meta)) as JobRecord
				for (const id of job.meta.dependencies)
					if (!byId.has(id))
						throw new Error(`Missing prerequisite ${id} for ${job.meta.id}; reconcile the retained source`)
			}
			return {
				jobs,
				nextOrder: maxOrder + 1,
				nextEventId: jobs.reduce((maximum, job) => Math.max(maximum, job.meta.event?.id ?? 0), sequence) + 1,
			}
		})()
	} finally {
		db?.close()
		rmSync(temporary, { recursive: true, force: true })
	}
}
function discover(root: string): string[] {
	const users = join(root, "users")
	assertRealDirectory(users)
	const ids = new Set(
		existsSync(users)
			? readdirSync(users).filter((id) => {
					assertRealDirectory(join(users, id))
					return lstatSync(join(users, id)).isDirectory()
				})
			: [],
	)
	const profiles = join(root, "shared", "users.json")
	if (existsSync(profiles)) {
		const value: unknown = readJobJson(profiles, (v) => v)
		const list = Array.isArray(value) ? value : (value as { users?: unknown[] }).users
		if (!Array.isArray(list)) throw new Error("Invalid profile registry")
		for (const item of list) {
			const id = (item as { id?: unknown }).id
			if (typeof id !== "string") throw new Error("Invalid profile ID")
			ids.add(id)
		}
	}
	for (const id of ids) if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error("Invalid user directory")
	return [...ids].sort()
}
function expectedFiles(source: Source): Map<string, unknown> {
	const files = new Map<string, unknown>()
	for (const job of source.jobs) {
		const dir = jobRelativePath(job.meta.id)
		files.set(`${dir}/meta.json`, job.meta)
		for (const [path, payload] of Object.entries(job.payloads)) files.set(`${dir}/${path}`, payload)
	}
	return files
}
function inventory(directory: string, prefix = ""): string[] {
	if (!existsSync(directory)) return []
	assertRealDirectory(directory)
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name),
			relative = prefix + name,
			stat = lstatSync(path)
		if (stat.isSymbolicLink()) throw new Error("Job migration destination must not contain symlinks")
		if (stat.isDirectory()) return inventory(path, relative + "/")
		if (!stat.isFile()) throw new Error("Invalid job migration destination entry")
		return [relative]
	})
}
function verifyFiles(directory: string, files: Map<string, unknown>, complete: boolean): void {
	for (const [relative, expected] of files)
		for (const suffix of ["", ".bak"]) {
			const path = join(directory, relative + suffix),
				actual = readJobJson(path, (v) => v)
			if (!isDeepStrictEqual(actual, expected))
				throw new Error(`Job migration verification mismatch: ${relative + suffix}`)
			if ((lstatSync(path).mode & 0o777) !== 0o600) throw new Error("Tool job files must be private")
		}
	const allowed = new Set(
		[...files.keys()]
			.flatMap((path) => [path, path + ".bak"])
			.concat(["state.json", "state.json.bak", ...(complete ? ["initialized"] : [])]),
	)
	for (const path of inventory(directory))
		if (!allowed.has(path) && !path.endsWith(".tmp") && !path.endsWith(".damaged"))
			throw new Error(`Unexpected job migration destination: ${path}`)
}
export function migrateToolJobs(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	assertRealDirectory(root)
	const plans = discover(root).map((userId) => {
		const source = readJobMigrationSource(join(root, "users", userId)),
			directory = join(root, "users", userId, "tool-jobs")
		const fingerprint = createHash("sha256").update(JSON.stringify(source)).digest("hex")
		const state: JobAllocation = {
			revision: 0,
			nextOrder: source.nextOrder,
			nextEventId: source.nextEventId,
			migrationFingerprint: fingerprint,
			migrationComplete: false,
		}
		const files = expectedFiles(source)
		assertRealDirectory(directory)
		let existing: JobAllocation | undefined
		for (const suffix of ["", ".bak"])
			if (existsSync(join(directory, "state.json" + suffix))) {
				const value = readJobJson(join(directory, "state.json" + suffix), parseAllocation)
				if (
					existing &&
					!isDeepStrictEqual(
						{ ...existing, migrationComplete: false },
						{ ...value, migrationComplete: false },
					)
				)
					throw new Error(`Conflicting job migration counters for ${userId}`)
				existing = value
			}
		if (existing && existing.migrationFingerprint !== fingerprint)
			throw new Error(`Conflicting job migration source for ${userId}`)
		const completed = existing?.migrationComplete && existsSync(join(directory, "initialized"))
		if (!completed || options.verify) {
			const allowed = new Set(
				[...files.keys()]
					.flatMap((path) => [path, path + ".bak"])
					.concat(["state.json", "state.json.bak", "initialized"]),
			)
			for (const path of inventory(directory)) {
				if (path.endsWith(".tmp") || path.endsWith(".damaged")) continue
				if (!allowed.has(path)) throw new Error(`Conflicting job migration destination: ${userId}/${path}`)
				if (
					files.has(path.replace(/\.bak$/, "")) &&
					!isDeepStrictEqual(
						readJobJson(join(directory, path), (v) => v),
						files.get(path.replace(/\.bak$/, "")),
					)
				)
					throw new Error(`Conflicting job migration record: ${userId}/${path}`)
			}
		}
		return { userId, source, directory, state, files, completed }
	})
	// Every user's source and destination is checked before the first destination write.
	for (const plan of plans) {
		if (options.dryRun) continue
		if (options.verify) {
			verifyFiles(plan.directory, plan.files, true)
			const expected = { ...plan.state, migrationComplete: true }
			for (const suffix of ["", ".bak"])
				if (
					!isDeepStrictEqual(
						readJobJson(join(plan.directory, "state.json" + suffix), parseAllocation),
						expected,
					)
				)
					throw new Error(`Job migration counter verification failed for ${plan.userId}`)
			const guard = readFileSync(join(plan.directory, "initialized"), "utf8")
			if (guard !== "initialized\n") throw new Error("Invalid job initialization guard")
			continue
		}
		if (plan.completed) continue
		mkdirSync(join(plan.directory, "items"), { recursive: true, mode: 0o700 })
		if (!writeJobJson(join(plan.directory, "state.json"), plan.state, parseAllocation))
			throw new Error("Job migration counter publication incomplete")
		for (const [relative, value] of plan.files) {
			const parse =
				relative.endsWith("/meta.json") && !relative.includes("/iterations/") ? parseJob : parsePayload
			if (!writeJobJson(join(plan.directory, relative), value, parse))
				throw new Error("Job migration record publication incomplete")
		}
		verifyFiles(plan.directory, plan.files, false)
		if (
			!writeJobJson(
				join(plan.directory, "state.json"),
				{ ...plan.state, migrationComplete: true },
				parseAllocation,
			)
		)
			throw new Error("Job migration completion publication incomplete")
		writeAtomicFile(join(plan.directory, "initialized"), "initialized\n")
	}
	return {
		mode: options.verify ? "verify" : options.dryRun ? "dry-run" : "migrate",
		users: plans.map((plan) => ({
			userId: plan.userId,
			jobs: plan.source.jobs.length,
			failureEvents: plan.source.jobs.filter((job) => job.meta.event).length,
			workflowIterations: plan.source.jobs.reduce(
				(n, job) =>
					n + Object.keys(job.payloads).filter((path) => /^iterations\/\d+\/meta.json$/.test(path)).length,
				0,
			),
			comicStrips: plan.source.jobs.filter((job) => job.payloads["comic.json"]).length,
			nextOrder: plan.state.nextOrder,
			nextEventId: plan.state.nextEventId,
			alreadyMigrated: Boolean(plan.completed),
		})),
	}
}

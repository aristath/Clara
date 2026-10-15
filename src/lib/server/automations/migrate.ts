import Database from "better-sqlite3"
import { copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { digest, envelope, readJson, writeCopies, type RecordCopy } from "../files/records.ts"
import { relativeRecord, type Collection } from "./files.ts"
import { mapRule, mapRun, type AutomationRuleRow, type AutomationRunRow } from "./legacy-fixture.ts"

type Row = Record<string, unknown>
const tables = ["automation_rules", "automation_runs", "automation_event_outbox", "automation_local_grants"] as const
function objectJson(text: unknown, label: string): Row {
	if (typeof text !== "string") throw new Error(`Missing ${label}`)
	const value = JSON.parse(text) as unknown
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}`)
	return value as Row
}
function time(value: unknown, label: string, nullable = false) {
	if (nullable && value === null) return
	if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`Invalid ${label}`)
}
/** Originals are only copied, never opened by SQLite. Include WAL in a stable private snapshot. */
export function readAutomationMigrationSource(directory: string) {
	assertRealDirectory(directory)
	const source = join(directory, ".state.sqlite")
	if (!existsSync(source)) {
		if (
			[".sessions.sqlite", ".state.sqlite-wal", ".state.sqlite-shm"].some((name) =>
				existsSync(join(directory, name)),
			)
		)
			throw new Error("Chat migration is required before automation migration")
		if (readdirSync(directory).some((name) => name !== "automations"))
			throw new Error("Existing user data has no state database; verify source availability before migration")
		return {
			rows: Object.fromEntries(tables.map((table) => [table, []])) as unknown as Record<
				(typeof tables)[number],
				Row[]
			>,
			warnings: [] as string[],
		}
	}
	const temporary = mkdtempSync(join(tmpdir(), "clara-automation-migration-"))
	let db: InstanceType<typeof Database> | undefined
	try {
		const names = [".state.sqlite", ".state.sqlite-wal", ".state.sqlite-shm"]
		const signature = (path: string) => {
			const stat = lstatSync(path, { throwIfNoEntry: false })
			if (!stat) return null
			if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Automation source must be regular files")
			return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
		}
		const before = names.map((name) => signature(join(directory, name)))
		for (let i = 0; i < names.length; i++)
			if (before[i]) copyFileSync(join(directory, names[i]), join(temporary, names[i]))
		if (names.some((name, i) => signature(join(directory, name)) !== before[i]))
			throw new Error("Automation source changed during snapshot; stop writers and retry")
		db = new Database(join(temporary, ".state.sqlite"), { readonly: true, fileMustExist: true })
		db.pragma("query_only=ON")
		const sql = db
		return sql.transaction(() => {
			const has = (name: string) =>
				Boolean(sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
			if (has(tables[0]) !== has(tables[1]))
				throw new Error("Incomplete automation rules/runs schema; preserve and reconcile source")
			const rows = Object.fromEntries(
				tables.map((table) => [
					table,
					has(table)
						? sql
								.prepare(
									`SELECT * FROM ${table} ORDER BY ${table === "automation_event_outbox" ? "event_id" : table === "automation_local_grants" ? "grant_id" : "id"}`,
								)
								.all()
						: [],
				]),
			) as Record<(typeof tables)[number], Row[]>
			const warnings: string[] = []
			const ruleIds = new Set(rows.automation_rules.map((row) => row.id)),
				runEvents = new Set<string>()
			for (const row of rows.automation_rules) {
				for (const field of ["created_at", "updated_at", "revision", "cooldown_ms", "retention_days"])
					time(row[field], field)
				for (const field of ["archived_at", "last_fired_at"]) time(row[field], field, true)
				objectJson(row.trigger_json, "rule trigger")
				objectJson(row.action_json, "rule action")
			}
			for (const row of rows.automation_runs) {
				if (!ruleIds.has(row.rule_id)) throw new Error(`Orphan automation run ${String(row.id)}`)
				if (
					typeof row.rule_name !== "string" ||
					!Number.isSafeInteger(row.rule_revision) ||
					Number(row.rule_revision) < 1
				)
					throw new Error(`Missing historical rule snapshot on run ${String(row.id)}; cannot invent it`)
				objectJson(row.trigger_payload_json, "run payload")
				objectJson(row.action_json, "run action")
				if (row.result_json !== null) objectJson(row.result_json, "run result")
				time(row.created_at, "run creation")
				time(row.completed_at, "run completion", true)
				const dedupe = JSON.stringify([row.rule_id, row.trigger_event_id])
				if (runEvents.has(dedupe)) throw new Error("Duplicate automation trigger identity")
				runEvents.add(dedupe)
				if (row.status === "pending_execution" && row.completed_at === null) {
					const result = row.result_json ? objectJson(row.result_json, "run result") : null
					if (!result?.commandId)
						warnings.push(
							`Run ${String(row.id)} has an uncertain pre-cutover execution; preserved pending, never automatically replayed`,
						)
				}
			}
			for (const row of rows.automation_local_grants) {
				if (!ruleIds.has(row.rule_id)) throw new Error(`Orphan local execution grant ${String(row.grant_id)}`)
				objectJson(row.trigger_json, "grant trigger")
				objectJson(row.action_json, "grant action")
				time(row.issued_at, "grant issue")
				time(row.revoked_at, "grant revocation", true)
				if (typeof row.rule_digest !== "string" || !row.rule_digest) throw new Error("Missing grant digest")
			}
			for (const row of rows.automation_event_outbox) {
				const event = objectJson(row.event_json, "event")
				if (event.id !== row.event_id) throw new Error("Outbox event identity mismatch")
				objectJson(JSON.stringify(event.payload), "event payload")
				for (const field of ["created_at", "attempts", "next_attempt_at"]) time(row[field], field)
				time(row.delivered_at, "delivery time", true)
			}
			return { rows, warnings }
		})()
	} finally {
		db?.close()
		rmSync(temporary, { recursive: true, force: true })
	}
}
function inventory(directory: string, prefix = ""): string[] {
	assertRealDirectory(directory)
	if (!existsSync(directory)) return []
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = prefix + entry.name
		if (entry.isSymbolicLink()) throw new Error(`Automation destination symlink: ${path}`)
		if (entry.isDirectory()) return inventory(join(directory, entry.name), path + "/")
		if (!entry.isFile()) throw new Error("Automation destination must contain regular files")
		return [path]
	})
}
function plan(directory: string) {
	const source = readAutomationMigrationSource(directory),
		files = new Map<string, RecordCopy>(),
		destination = join(directory, "automations")
	const put = (kind: Collection, id: unknown, value: Row, separate: string[]) => {
		if (typeof id !== "string" || !id) throw new Error("Missing automation identity")
		const meta: Row = { ...value, id },
			body: Row = {}
		for (const field of separate) {
			body[field] = meta[field]
			delete meta[field]
		}
		if (separate.length) {
			meta._bodyKeys = separate
			files.set(`${relativeRecord(kind, id)}/body.json`, envelope(body, 0))
		}
		files.set(`${relativeRecord(kind, id)}/meta.json`, envelope(meta, 0))
	}
	for (const row of source.rows.automation_rules)
		put("rules", row.id, mapRule(row as unknown as AutomationRuleRow) as unknown as Row, ["trigger", "action"])
	for (const row of source.rows.automation_runs)
		put("runs", row.id, mapRun(row as unknown as AutomationRunRow) as unknown as Row, [
			"triggerPayload",
			"action",
			"result",
		])
	for (const row of source.rows.automation_event_outbox) {
		const event = objectJson(row.event_json, "event"),
			observation = event.observation as Row | undefined
		put(
			"events",
			row.event_id,
			{
				event,
				createdAt: row.created_at,
				deliveredAt: row.delivered_at,
				attempts: row.attempts,
				nextAttemptAt: row.next_attempt_at,
				lastError: row.last_error,
				devicePubkey: event.devicePubkey ?? null,
				deletionCategory: observation?.deletionCategory ?? null,
				recordType: (event.payload as Row).recordType ?? null,
			},
			["event"],
		)
	}
	for (const row of source.rows.automation_local_grants)
		put("grants", row.grant_id, row, ["trigger_json", "action_json"])
	const fingerprint = digest(JSON.stringify(source.rows))
	files.set("state.json", envelope({ nextRevision: 1, migrationFingerprint: fingerprint }, 0))
	// Preflight every byte before publishing any record for any user. No newer destination is overwritten.
	for (const path of inventory(destination)) {
		if (path.endsWith(".tmp") || path.endsWith(".damaged")) continue
		if (path === "initialized") {
			if (readFileSync(join(destination, path), "utf8") !== "initialized\n")
				throw new Error("Invalid automation migration guard")
			continue
		}
		const expected = files.get(path.replace(/\.bak$/, ""))
		if (!expected || !isDeepStrictEqual(readJson(join(destination, path)), expected))
			throw new Error(`Conflicting/newer automation destination: ${path}; preserved`)
	}
	return { source, files, destination, fingerprint }
}
function verifyPlan(planned: ReturnType<typeof plan>, guard = true) {
	for (const [path, value] of planned.files)
		for (const suffix of ["", ".bak"]) {
			const full = join(planned.destination, path + suffix)
			if (!isDeepStrictEqual(readJson(full), value))
				throw new Error(`Automation migration mismatch at ${path + suffix}`)
			if ((lstatSync(full).mode & 0o777) !== 0o600) throw new Error("Automation records must be private")
		}
	for (const kind of ["rules", "runs", "events", "grants", "effects", "pending"]) {
		assertRealDirectory(join(planned.destination, kind))
		if (!lstatSync(join(planned.destination, kind), { throwIfNoEntry: false })?.isDirectory())
			throw new Error(`Missing automation ${kind} inventory`)
	}
	if (guard && readFileSync(join(planned.destination, "initialized"), "utf8") !== "initialized\n")
		throw new Error("Automation migration incomplete")
}
export function migrateAutomations(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	assertRealDirectory(root)
	const users = join(root, "users")
	assertRealDirectory(users)
	if (!existsSync(users)) throw new Error("Missing user inventory; cannot assume empty automation data")
	const entries = readdirSync(users, { withFileTypes: true })
	if (entries.some((entry) => entry.isSymbolicLink()))
		throw new Error("User inventory contains a symlink; resolve before migration")
	const planned = entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => {
			if (!/^[a-z0-9_-]+$/.test(entry.name)) throw new Error("Unsafe user directory")
			return { userId: entry.name, ...plan(join(users, entry.name)) }
		})
	if (!options.dryRun)
		for (const item of planned) {
			if (options.verify) {
				verifyPlan(item)
				continue
			}
			for (const kind of ["rules", "runs", "events", "grants", "effects", "pending"])
				mkdirSync(join(item.destination, kind), { recursive: true, mode: 0o700 })
			for (const [path, value] of item.files) writeCopies(join(item.destination, path), value)
			verifyPlan(item, false)
			writeAtomicFile(join(item.destination, "initialized"), "initialized\n")
			verifyPlan(item)
		}
	return {
		mode: options.verify ? "verify" : options.dryRun ? "dry-run" : "migrate",
		users: planned.map((item) => ({
			userId: item.userId,
			rules: item.source.rows.automation_rules.length,
			runs: item.source.rows.automation_runs.length,
			events: item.source.rows.automation_event_outbox.length,
			grants: item.source.rows.automation_local_grants.length,
			fingerprint: item.fingerprint,
			warnings: item.source.warnings,
		})),
	}
}

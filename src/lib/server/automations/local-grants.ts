import type { Database as DatabaseType } from "better-sqlite3"
import { canonicalJsonLoose } from "@clara/pipe"
import { createHash, randomUUID } from "node:crypto"
import { ensureAutomationSchema, type AutomationRule, type AutomationStore, type AutomationTriggerKind } from "./store"

export interface AutomationLocalGrant {
	id: string
	ruleId: string
	ruleRevision: number
	devicePubkey: string
	ruleDigest: string
	issuedAt: number
}

export interface AutomationLocalGrantRow {
	grant_id: string
	rule_id: string
	device_pubkey: string
	rule_revision: number
	rule_name: string
	trigger_json: string
	action_json: string
	authority: AutomationRule["authority"]
	cooldown_ms: number
	retention_days: number
	rule_digest: string
	issued_at: number
	revoked_at: number | null
}

type Json = Record<string, unknown>

const LOCAL_TRIGGER_KINDS = new Set<AutomationTriggerKind>([
	"time",
	"calendar",
	"todo",
	"notification",
	"location",
	"activity",
	"charging",
	"connectivity",
	"health",
])
const LOCAL_PHONE_COMMANDS = new Set(["alarm_set", "timer_start", "flashlight_set", "volume_adjust", "media_control"])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_DEVICE_KEY = 1_024

export function ensureAutomationLocalExecutionSchema(db: DatabaseType): void {
	ensureAutomationSchema(db)
	db.exec(`
		CREATE TABLE IF NOT EXISTS automation_local_grants (
		  grant_id TEXT PRIMARY KEY,
		  rule_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
		  device_pubkey TEXT NOT NULL,
		  rule_revision INTEGER NOT NULL CHECK(rule_revision >= 1),
		  rule_name TEXT NOT NULL,
		  trigger_json TEXT NOT NULL CHECK(json_valid(trigger_json)),
		  action_json TEXT NOT NULL CHECK(json_valid(action_json)),
		  authority TEXT NOT NULL CHECK(authority = 'execution'),
		  cooldown_ms INTEGER NOT NULL,
		  retention_days INTEGER NOT NULL,
		  rule_digest TEXT NOT NULL,
		  issued_at INTEGER NOT NULL,
		  revoked_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_automation_local_grants_rule
		  ON automation_local_grants(rule_id, rule_revision, revoked_at);
		CREATE INDEX IF NOT EXISTS idx_automation_local_grants_device
		  ON automation_local_grants(device_pubkey, revoked_at);
	`)
}

export function isAutomationLocallyExecutable(rule: AutomationRule): boolean {
	if (
		!rule.enabled ||
		rule.archivedAt !== null ||
		!rule.devicePubkey ||
		rule.authority !== "execution" ||
		!LOCAL_TRIGGER_KINDS.has(rule.trigger.kind as AutomationTriggerKind)
	) {
		return false
	}
	if (rule.trigger.kind === "todo" && rule.trigger.event !== "due") return false
	if (rule.trigger.kind === "calendar" && rule.trigger.event !== "starting") return false
	if (rule.action.kind === "notify") return true
	return rule.action.kind === "phone_command" && LOCAL_PHONE_COMMANDS.has(String(rule.action.commandKind))
}

export function claimAutomationLocalExecution(
	payload: Json,
	devicePubkey: string,
	store: AutomationStore,
	now = Date.now(),
	grantId: string = randomUUID(),
): AutomationLocalGrant {
	assertExactKeys(payload, new Set(["id", "expected_revision"]))
	const device = boundedText(devicePubkey, MAX_DEVICE_KEY, "device_identity_required")
	const id = boundedText(payload.id, 100, "automation_id_invalid")
	const revision = safeInteger(payload.expected_revision, 1, Number.MAX_SAFE_INTEGER, "automation_revision_invalid")
	const at = safeTime(now)
	const normalizedGrantId = uuid(grantId, "automation_local_grant_id_invalid")
	const rule = store.getRule(id)
	if (rule?.devicePubkey !== device) throw new Error("automation_not_found")
	if (rule.revision !== revision) throw new Error("automation_revision_conflict")
	if (!isAutomationLocallyExecutable(rule)) throw new Error("automation_local_execution_ineligible")
	const digest = automationLocalRuleDigest(rule)
	ensureAutomationLocalExecutionSchema(store.db)
	store.db.transaction(() => {
		store.db
			.prepare(`UPDATE automation_local_grants SET revoked_at = ? WHERE rule_id = ? AND revoked_at IS NULL`)
			.run(at, rule.id)
		store.db
			.prepare(
				`INSERT INTO automation_local_grants
				 (grant_id, rule_id, device_pubkey, rule_revision, rule_name, trigger_json, action_json,
				  authority, cooldown_ms, retention_days, rule_digest, issued_at, revoked_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 'execution', ?, ?, ?, ?, NULL)`,
			)
			.run(
				normalizedGrantId,
				rule.id,
				device,
				rule.revision,
				rule.name,
				canonicalJsonLoose(rule.trigger),
				canonicalJsonLoose(rule.action),
				rule.cooldownMs,
				rule.retentionDays,
				digest,
				at,
			)
	})()
	return {
		id: normalizedGrantId,
		ruleId: rule.id,
		ruleRevision: rule.revision,
		devicePubkey: device,
		ruleDigest: digest,
		issuedAt: at,
	}
}

export function releaseAutomationLocalExecution(
	payload: Json,
	devicePubkey: string,
	store: AutomationStore,
	now = Date.now(),
): boolean {
	assertExactKeys(payload, new Set(["id", "grant_id"]))
	const device = boundedText(devicePubkey, MAX_DEVICE_KEY, "device_identity_required")
	const ruleId = boundedText(payload.id, 100, "automation_id_invalid")
	const grantId = uuid(payload.grant_id, "automation_local_grant_id_invalid")
	const at = safeTime(now)
	const rule = store.getRule(ruleId)
	if (rule?.devicePubkey !== device) throw new Error("automation_not_found")
	ensureAutomationLocalExecutionSchema(store.db)
	return (
		store.db
			.prepare(
				`UPDATE automation_local_grants SET revoked_at = ?
				 WHERE grant_id = ? AND rule_id = ? AND device_pubkey = ? AND revoked_at IS NULL`,
			)
			.run(at, grantId, ruleId, device).changes === 1
	)
}

export function activeAutomationLocalGrant(db: DatabaseType, rule: AutomationRule): AutomationLocalGrant | null {
	if (!isAutomationLocallyExecutable(rule) || !rule.devicePubkey) return null
	ensureAutomationLocalExecutionSchema(db)
	const row = db
		.prepare(
			`SELECT * FROM automation_local_grants
			 WHERE rule_id = ? AND device_pubkey = ? AND rule_revision = ? AND rule_digest = ? AND revoked_at IS NULL
			 ORDER BY issued_at DESC LIMIT 1`,
		)
		.get(rule.id, rule.devicePubkey, rule.revision, automationLocalRuleDigest(rule)) as
		| AutomationLocalGrantRow
		| undefined
	return row ? mapGrant(row) : null
}

export function automationLocalGrantForReport(
	db: DatabaseType,
	grantId: string,
	devicePubkey: string,
): AutomationLocalGrantRow | null {
	ensureAutomationLocalExecutionSchema(db)
	return (
		(db
			.prepare(`SELECT * FROM automation_local_grants WHERE grant_id = ? AND device_pubkey = ?`)
			.get(grantId, devicePubkey) as AutomationLocalGrantRow | undefined) ?? null
	)
}

export function automationLocalGrantedRule(row: AutomationLocalGrantRow): AutomationRule {
	return {
		id: row.rule_id,
		name: row.rule_name,
		enabled: true,
		devicePubkey: row.device_pubkey,
		trigger: JSON.parse(row.trigger_json) as Json,
		action: JSON.parse(row.action_json) as Json,
		authority: row.authority,
		cooldownMs: row.cooldown_ms,
		retentionDays: row.retention_days,
		createdBy: "local-grant",
		createdAt: row.issued_at,
		updatedAt: row.issued_at,
		revision: row.rule_revision,
		archivedAt: null,
		lastFiredAt: null,
	}
}

export function revokeAutomationLocalGrantsForDevice(db: DatabaseType, devicePubkey: string, now = Date.now()): number {
	ensureAutomationLocalExecutionSchema(db)
	return db
		.prepare(`UPDATE automation_local_grants SET revoked_at = ? WHERE device_pubkey = ? AND revoked_at IS NULL`)
		.run(safeTime(now), boundedText(devicePubkey, MAX_DEVICE_KEY, "device_identity_required")).changes
}

export function automationLocalRuleDigest(rule: AutomationRule): string {
	return createHash("sha256")
		.update(
			canonicalJsonLoose({
				id: rule.id,
				revision: rule.revision,
				devicePubkey: rule.devicePubkey,
				trigger: rule.trigger,
				action: rule.action,
				authority: rule.authority,
				cooldownMs: rule.cooldownMs,
				retentionDays: rule.retentionDays,
			}),
		)
		.digest("hex")
}

function mapGrant(row: AutomationLocalGrantRow): AutomationLocalGrant {
	return {
		id: row.grant_id,
		ruleId: row.rule_id,
		ruleRevision: row.rule_revision,
		devicePubkey: row.device_pubkey,
		ruleDigest: row.rule_digest,
		issuedAt: row.issued_at,
	}
}

function boundedText(value: unknown, max: number, error: string): string {
	if (typeof value !== "string") throw new Error(error)
	const normalized = value.trim()
	if (!normalized || normalized.length > max || [...normalized].some(invalidControl)) throw new Error(error)
	return normalized
}

function invalidControl(value: string): boolean {
	const code = value.codePointAt(0)!
	return code < 0x20 || code === 0x7f
}

function safeInteger(value: unknown, min: number, max: number, error: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(error)
	return value as number
}

function safeTime(value: unknown): number {
	return safeInteger(value, 0, Number.MAX_SAFE_INTEGER, "automation_local_run_time_invalid")
}

function uuid(value: unknown, error: string): string {
	const id = boundedText(value, 100, error).toLowerCase()
	if (!UUID.test(id)) throw new Error(error)
	return id
}

function assertExactKeys(value: Json, allowed: Set<string>): void {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("automation_local_payload_invalid")
	if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error("automation_local_payload_field_invalid")
}

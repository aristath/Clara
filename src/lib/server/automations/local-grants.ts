import { canonicalJsonLoose } from "@clara/pipe"
import { createHash, randomUUID } from "node:crypto"
import { type AutomationRule, type AutomationStore, type AutomationTriggerKind } from "./store"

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
const LOCAL_PHONE_COMMANDS = new Set(["flashlight_set", "volume_adjust", "media_control"])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_DEVICE_KEY = 1_024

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
	store.atomic(() => {
		for (const row of store.files.metadata("grants", true))
			if (row.rule_id === rule.id) {
				const old = store.files.read<AutomationLocalGrantRow>("grants", row.id)!
				store.files.put("grants", row.id, { ...old, revoked_at: at }, ["trigger_json", "action_json"])
			}
		store.files.put(
			"grants",
			normalizedGrantId,
			{
				grant_id: normalizedGrantId,
				rule_id: rule.id,
				device_pubkey: device,
				rule_revision: rule.revision,
				rule_name: rule.name,
				trigger_json: canonicalJsonLoose(rule.trigger),
				action_json: canonicalJsonLoose(rule.action),
				authority: "execution",
				cooldown_ms: rule.cooldownMs,
				retention_days: rule.retentionDays,
				rule_digest: digest,
				issued_at: at,
				revoked_at: null,
			},
			["trigger_json", "action_json"],
		)
	})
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
	return store.atomic(() => {
		const row = store.files.read<AutomationLocalGrantRow>("grants", grantId)
		if (row?.rule_id !== ruleId || row.device_pubkey !== device || row.revoked_at !== null) return false
		store.files.put("grants", grantId, { ...row, revoked_at: at }, ["trigger_json", "action_json"])
		return true
	})
}
export function activeAutomationLocalGrant(store: AutomationStore, rule: AutomationRule): AutomationLocalGrant | null {
	if (!isAutomationLocallyExecutable(rule) || !rule.devicePubkey) return null
	const row = store.files
		.metadata("grants", true)
		.filter(
			(row) =>
				row.rule_id === rule.id &&
				row.device_pubkey === rule.devicePubkey &&
				row.rule_revision === rule.revision &&
				row.rule_digest === automationLocalRuleDigest(rule),
		)
		.sort((a, b) => Number(b.issued_at) - Number(a.issued_at))[0]
	return row ? mapGrant(store.files.read<AutomationLocalGrantRow>("grants", row.id)!) : null
}
export function automationLocalGrantForReport(
	store: AutomationStore,
	grantId: string,
	devicePubkey: string,
): AutomationLocalGrantRow | null {
	const row = store.files.read<AutomationLocalGrantRow>("grants", grantId)
	return row?.device_pubkey === devicePubkey ? row : null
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

export function revokeAutomationLocalGrantsForDevice(
	store: AutomationStore,
	devicePubkey: string,
	now = Date.now(),
): number {
	const at = safeTime(now),
		device = boundedText(devicePubkey, MAX_DEVICE_KEY, "device_identity_required")
	return store.atomic(() => {
		let count = 0
		for (const meta of store.files.metadata("grants", true))
			if (meta.device_pubkey === device) {
				const row = store.files.read<AutomationLocalGrantRow>("grants", meta.id)!
				store.files.put("grants", meta.id, { ...row, revoked_at: at }, ["trigger_json", "action_json"])
				count++
			}
		return count
	})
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

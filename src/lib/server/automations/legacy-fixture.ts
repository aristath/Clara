import type { Database as DatabaseType } from "better-sqlite3"
import type {
	AutomationRule,
	AutomationRun,
	AutomationAuthority,
	AutomationRunStatus,
	AutomationTriggerKind,
} from "./store.ts"
export interface AutomationRuleRow {
	id: string
	name: string
	enabled: number
	device_pubkey: string | null
	trigger_json: string
	action_json: string
	authority: AutomationAuthority
	cooldown_ms: number
	retention_days: number
	created_by: string
	created_at: number
	updated_at: number
	revision: number
	archived_at: number | null
	last_fired_at: number | null
}

export interface AutomationRunRow {
	id: string
	rule_id: string
	rule_name: string | null
	rule_revision: number | null
	device_pubkey: string | null
	trigger_event_id: string
	trigger_kind: AutomationTriggerKind
	trigger_payload_json: string
	action_json: string
	authority: AutomationAuthority
	status: AutomationRunStatus
	created_at: number
	completed_at: number | null
	result_json: string | null
	error: string | null
}

export function ensureAutomationSchema(db: DatabaseType): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS automation_rules (
		  id TEXT PRIMARY KEY,
		  name TEXT NOT NULL,
		  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
		  device_pubkey TEXT,
		  trigger_json TEXT NOT NULL CHECK(json_valid(trigger_json)),
		  action_json TEXT NOT NULL CHECK(json_valid(action_json)),
		  authority TEXT NOT NULL CHECK(authority IN ('observation', 'recommendation', 'preparation', 'confirmation', 'execution')),
		  cooldown_ms INTEGER NOT NULL CHECK(cooldown_ms BETWEEN 0 AND 2592000000),
		  retention_days INTEGER NOT NULL CHECK(retention_days BETWEEN 1 AND 3650),
		  created_by TEXT NOT NULL,
		  created_at INTEGER NOT NULL,
		  updated_at INTEGER NOT NULL,
		  revision INTEGER NOT NULL CHECK(revision >= 1),
		  archived_at INTEGER,
		  last_fired_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_automation_rules_active ON automation_rules(archived_at, enabled, updated_at DESC);
		CREATE INDEX IF NOT EXISTS idx_automation_rules_device ON automation_rules(device_pubkey, archived_at, enabled);
		CREATE TABLE IF NOT EXISTS automation_runs (
		  id TEXT PRIMARY KEY,
		  rule_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE RESTRICT,
		  rule_name TEXT NOT NULL,
		  rule_revision INTEGER NOT NULL CHECK(rule_revision >= 1),
		  device_pubkey TEXT,
		  trigger_event_id TEXT NOT NULL,
		  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('time', 'calendar', 'todo', 'notification', 'location', 'activity', 'charging', 'connectivity', 'health', 'clara')),
		  trigger_payload_json TEXT NOT NULL CHECK(json_valid(trigger_payload_json)),
		  action_json TEXT NOT NULL CHECK(json_valid(action_json)),
		  authority TEXT NOT NULL CHECK(authority IN ('observation', 'recommendation', 'preparation', 'confirmation', 'execution')),
		  status TEXT NOT NULL CHECK(status IN ('observed', 'recommended', 'prepared', 'pending_confirmation', 'pending_execution', 'executed', 'denied', 'skipped', 'failed', 'cancelled')),
		  created_at INTEGER NOT NULL,
		  completed_at INTEGER,
		  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
		  error TEXT,
		  UNIQUE(rule_id, trigger_event_id)
		);
		CREATE INDEX IF NOT EXISTS idx_automation_runs_rule_time ON automation_runs(rule_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_automation_runs_pending ON automation_runs(status, created_at);
	`)
	const runColumns = db.prepare(`PRAGMA table_info(automation_runs)`).all() as { name: string }[]
	if (!runColumns.some((column) => column.name === "rule_name")) {
		db.exec(`ALTER TABLE automation_runs ADD COLUMN rule_name TEXT`)
	}
	if (!runColumns.some((column) => column.name === "rule_revision")) {
		db.exec(`ALTER TABLE automation_runs ADD COLUMN rule_revision INTEGER`)
	}
	db.exec(`
		UPDATE automation_runs
		SET rule_name = COALESCE(rule_name, (SELECT name FROM automation_rules WHERE id = automation_runs.rule_id), 'Automation'),
		    rule_revision = COALESCE(rule_revision, (SELECT revision FROM automation_rules WHERE id = automation_runs.rule_id), 1)
		WHERE rule_name IS NULL OR rule_revision IS NULL
	`)
}

export function mapRule(row: AutomationRuleRow): AutomationRule {
	return {
		id: row.id,
		name: row.name,
		enabled: row.enabled === 1,
		devicePubkey: row.device_pubkey,
		trigger: JSON.parse(row.trigger_json) as Record<string, unknown>,
		action: JSON.parse(row.action_json) as Record<string, unknown>,
		authority: row.authority,
		cooldownMs: row.cooldown_ms,
		retentionDays: row.retention_days,
		createdBy: row.created_by,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		revision: row.revision,
		archivedAt: row.archived_at,
		lastFiredAt: row.last_fired_at,
	}
}

export function mapRun(row: AutomationRunRow): AutomationRun {
	return {
		id: row.id,
		ruleId: row.rule_id,
		ruleName: row.rule_name ?? "Automation",
		ruleRevision: row.rule_revision ?? 1,
		devicePubkey: row.device_pubkey,
		triggerEventId: row.trigger_event_id,
		triggerKind: row.trigger_kind,
		triggerPayload: JSON.parse(row.trigger_payload_json) as Record<string, unknown>,
		action: JSON.parse(row.action_json) as Record<string, unknown>,
		authority: row.authority,
		status: row.status,
		createdAt: row.created_at,
		completedAt: row.completed_at,
		result: row.result_json ? (JSON.parse(row.result_json) as Record<string, unknown>) : null,
		error: row.error,
	}
}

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

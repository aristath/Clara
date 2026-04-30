import Database from "better-sqlite3"
import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

const DBS_DIR = join(homedir(), ".assistant", "dbs")
mkdirSync(DBS_DIR, { recursive: true })

const db = new Database(join(DBS_DIR, "runs.db"))
db.pragma("journal_mode = WAL")
db.exec(`
  CREATE TABLE IF NOT EXISTS run_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT    NOT NULL,
    workflow_id   TEXT    NOT NULL,
    workflow_name TEXT,
    step_id       TEXT,
    step_label    TEXT,
    loop_path     TEXT,
    event_type    TEXT    NOT NULL,
    role          TEXT,
    tool_name     TEXT,
    content       TEXT,
    tokens        INTEGER,
    ts            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_re_run_id      ON run_events(run_id);
  CREATE INDEX IF NOT EXISTS idx_re_workflow_id ON run_events(workflow_id);
  CREATE INDEX IF NOT EXISTS idx_re_event_type  ON run_events(event_type);
  CREATE TABLE IF NOT EXISTS event_summaries (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    source_event_id INTEGER NOT NULL REFERENCES run_events(id),
    content         TEXT    NOT NULL,
    ts              TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`)

const insertStmt = db.prepare(`
  INSERT INTO run_events
    (run_id, workflow_id, workflow_name, step_id, step_label, loop_path, event_type, role, tool_name, content, tokens)
  VALUES
    (@runId, @workflowId, @workflowName, @stepId, @stepLabel, @loopPath, @eventType, @role, @toolName, @content, @tokens)
`)

export interface StepLogFields {
	eventType: string
	stepId?: string
	stepLabel?: string
	loopPath?: string
	role?: string
	toolName?: string
	content?: string
}

export type StepLogFn = (eventType: string, toolName?: string, content?: string) => void

export interface RunLogger {
	runId: string
	log(fields: StepLogFields): void
	finish(status: "done" | "error" | "cancelled"): void
}

export function startRunLog(workflowId: string, workflowName: string): RunLogger {
	const runId = randomUUID()

	const log = (fields: StepLogFields) => {
		const tokens = fields.content ? Math.ceil(fields.content.length / 4) : null
		insertStmt.run({
			runId,
			workflowId,
			workflowName,
			stepId: fields.stepId ?? null,
			stepLabel: fields.stepLabel ?? null,
			loopPath: fields.loopPath ?? null,
			eventType: fields.eventType,
			role: fields.role ?? null,
			toolName: fields.toolName ?? null,
			content: fields.content ?? null,
			tokens,
		})
	}

	log({ eventType: "run_start" })

	return {
		runId,
		log,
		finish(status) {
			const eventType = status === "done" ? "run_end" : status === "error" ? "run_error" : "run_cancelled"
			log({ eventType })
		},
	}
}

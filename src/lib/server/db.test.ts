import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionsDb } from './db';

describe('createSessionsDb', () => {
	it('creates schema and basic CRUD works', () => {
		const { stmts } = createSessionsDb(':memory:');
		const now = Date.now();
		stmts.insertSession.run('s1', 'first', now, now, null);
		const row = stmts.getSession.get('s1') as { name: string };
		expect(row.name).toBe('first');
	});

	it('bumpSession updates updated_at without touching name', () => {
		const { stmts } = createSessionsDb(':memory:');
		const t0 = 1000;
		stmts.insertSession.run('s1', 'first', t0, t0, null);
		stmts.bumpSession.run(2000, 's1');
		const row = stmts.getSession.get('s1') as { name: string; updated_at: number };
		expect(row.name).toBe('first');
		expect(row.updated_at).toBe(2000);
	});

	it('listSessions orders by updated_at DESC', () => {
		const { stmts } = createSessionsDb(':memory:');
		stmts.insertSession.run('a', 'A', 1000, 1000, null);
		stmts.insertSession.run('b', 'B', 1000, 2000, null);
		stmts.insertSession.run('c', 'C', 1000, 1500, null);
		const rows = stmts.listSessions.all() as Array<{ id: string }>;
		expect(rows.map((r) => r.id)).toEqual(['b', 'c', 'a']);
	});

	it('creates durable run history tables', () => {
		const { stmts } = createSessionsDb(':memory:');
		const now = Date.now();
		stmts.insertRunRecord.run('r1', 'chat', 'Chat', 's1', 'running', null, null, now, now);
		stmts.appendRunEvent.run('r1', 'chunk', JSON.stringify({ text: 'hi' }), now);
		stmts.updateRunRecord.run('done', 'ok', null, now + 1, 'r1');

		const runs = stmts.listRunRecords.all(10) as Array<{ id: string; status: string }>;
		const events = stmts.listRunEvents.all('r1', 10) as Array<{ event_type: string }>;
		expect(runs).toMatchObject([{ id: 'r1', status: 'done' }]);
		expect(events).toMatchObject([{ event_type: 'chunk' }]);
	});

	it('migrates old pipeline run history rows to task rows', () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-sessions-db-'));
		const path = join(dir, '.sessions.sqlite');
		try {
			const db = new Database(path);
			db.exec(`
				CREATE TABLE run_records (
					id         TEXT PRIMARY KEY,
					kind       TEXT NOT NULL CHECK(kind IN ('chat', 'pipeline')),
					title      TEXT NOT NULL,
					ref_id     TEXT,
					status     TEXT NOT NULL CHECK(status IN ('running', 'done', 'error', 'cancelled', 'interrupted')),
					summary    TEXT,
					error      TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE run_events (
					id         INTEGER PRIMARY KEY AUTOINCREMENT,
					run_id     TEXT NOT NULL REFERENCES run_records(id) ON DELETE CASCADE,
					event_type TEXT NOT NULL,
					payload    TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
				INSERT INTO run_records (id, kind, title, ref_id, status, summary, error, created_at, updated_at)
				VALUES ('r1', 'pipeline', 'Old automation', 'daily-research', 'done', NULL, NULL, 1000, 1000);
				INSERT INTO run_events (run_id, event_type, payload, created_at)
				VALUES ('r1', 'node:start', '{}', 1000);
			`);
			db.close();

			const handle = createSessionsDb(path);
			const rows = handle.stmts.listRunRecords.all(10) as Array<{ id: string; kind: string }>;
			expect(rows).toMatchObject([{ id: 'r1', kind: 'task' }]);
			expect(() => {
				handle.stmts.insertRunRecord.run('r2', 'task', 'New task', 'daily-research', 'running', null, null, 2000, 2000);
			}).not.toThrow();
			expect(handle.stmts.listRunEvents.all('r1', 10)).toMatchObject([{ event_type: 'node:start' }]);
			handle.db.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ASSISTANT_DIR } from '../../user-context.ts'
import { initializeAppSchema } from './schema'
import { buildScheduledTasksStore } from './scheduled-tasks-store'
import { buildSettingsStore } from './settings-store'
import { prepareAppStatements } from './statements'
import { buildTaskRunsStore } from './task-runs-store'
import { buildWorkQueueStore } from './work-queue-store'

export type {
	ScheduledTask,
	ScheduledTaskInput,
	ScheduledTaskState,
	ScheduledTaskStatePatch,
	ScheduledTaskStatus,
	TaskRun,
	TaskRunEvent,
	TaskRunInput,
	TaskRunMode,
	TaskRunPatch,
	TaskRunStatus,
	TaskRunStep,
	TaskRunStepInput,
	TaskRunStepResumePolicy,
	TaskRunStepStatus,
	WorkItem,
	WorkItemCompletion,
	WorkItemInput,
	WorkQueueStatus,
} from './types'

export const APP_DB_PATH = join(ASSISTANT_DIR, 'app.sqlite')

function buildAppHandle(db: DatabaseType) {
	initializeAppSchema(db)
	const stmts = prepareAppStatements(db)
	return {
		db,
		stmts,
		...buildSettingsStore(stmts),
		...buildScheduledTasksStore(db, stmts),
		...buildWorkQueueStore(db, stmts),
		...buildTaskRunsStore(stmts),
	}
}

export type AppHandle = ReturnType<typeof buildAppHandle>

export function createAppDb(path = APP_DB_PATH): AppHandle {
	if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	return buildAppHandle(db)
}

let appHandle: AppHandle | null = null

export function getAppHandle(): AppHandle {
	if (!appHandle) appHandle = createAppDb()
	return appHandle
}

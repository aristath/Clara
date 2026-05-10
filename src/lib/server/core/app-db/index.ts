import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ASSISTANT_DIR } from '../paths.ts'
import { initializeAppSchema } from './schema.ts'
import { buildScheduledTasksStore } from './scheduled-tasks-store.ts'
import { buildSettingsStore } from './settings-store.ts'
import { prepareAppStatements } from './statements.ts'
import { buildTaskRunsStore } from './task-runs-store.ts'
import { buildWorkQueueStore } from './work-queue-store.ts'
import { buildWorkingMemoryStore } from './working-memory-store.ts'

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
	WorkItemRunMode,
	WorkQueueStatus,
	WorkingMemory,
	WorkingMemoryInput,
	WorkingMemoryPatch,
	WorkingMemoryStatus,
	ProactiveAction,
	ProactiveActionInput,
	ProactiveActionStatus,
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
		...buildWorkingMemoryStore(stmts),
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

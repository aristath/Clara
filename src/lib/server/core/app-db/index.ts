import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { mkdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { securityFiles } from "../security-records.ts"
import { CLARA_DIR } from "../paths.ts"
import { initializeAppSchema } from "./schema.ts"
import { buildSettingsStore } from "./settings-store.ts"
import { prepareAppStatements } from "./statements.ts"
import { buildPairedDevicesStore } from "../../edge/devices.ts"
import { installSyncAvailableTriggers } from "../../sync/change-signal.ts"
import { buildPlaybookRunsStore } from "./playbook-runs-store.ts"
import { buildWorkQueueStore } from "./work-queue-store.ts"

export type {
	PlaybookRun,
	PlaybookRunEvent,
	PlaybookRunInput,
	PlaybookRunMode,
	PlaybookRunPatch,
	PlaybookRunStatus,
	PlaybookRunStep,
	PlaybookRunStepInput,
	PlaybookRunStepResumePolicy,
	PlaybookRunStepStatus,
	WorkItem,
	WorkItemCompletion,
	WorkItemInput,
	WorkQueueStatus,
} from "./types"

const APP_DB_PATH = join(CLARA_DIR, "app.sqlite")

function buildAppHandle(db: DatabaseType, securityRoot: string) {
	initializeAppSchema(db)
	installSyncAvailableTriggers(db, () => null, [{ table: "app_settings", entity: "settings" }])
	const stmts = prepareAppStatements(db)
	return {
		db,
		stmts,
		...buildSettingsStore(stmts),
		...buildPairedDevicesStore(securityFiles(securityRoot)),
		...buildWorkQueueStore(db, stmts),
		...buildPlaybookRunsStore(stmts),
	}
}

export type AppHandle = ReturnType<typeof buildAppHandle>

export function createAppDb(
	path = APP_DB_PATH,
	securityRoot = path === APP_DB_PATH
		? CLARA_DIR
		: path === ":memory:"
			? join(CLARA_DIR, ".test-apps", randomUUID())
			: join(dirname(path), `${basename(path)}.files`),
): AppHandle {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	return buildAppHandle(db, securityRoot)
}

let appHandle: AppHandle | null = null

export function getAppHandle(): AppHandle {
	appHandle ??= createAppDb()
	return appHandle
}

export function __setAppHandleForTests(handle: AppHandle | null): void {
	appHandle = handle
}

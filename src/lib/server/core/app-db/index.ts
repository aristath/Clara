import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { CLARA_DIR } from "../paths.ts"
import { buildIdentityStore } from "./identity-store.ts"
import { initializeAppSchema } from "./schema.ts"
import { buildSettingsStore } from "./settings-store.ts"
import { prepareAppStatements } from "./statements.ts"
import { buildPairedDevicesStore } from "../../edge/devices.ts"

const APP_DB_PATH = join(CLARA_DIR, "app.sqlite")

function buildAppHandle(db: DatabaseType) {
	initializeAppSchema(db)
	const stmts = prepareAppStatements(db)
	return {
		db,
		stmts,
		...buildSettingsStore(stmts),
		...buildIdentityStore(stmts),
		...buildPairedDevicesStore(db),
	}
}

export type AppHandle = ReturnType<typeof buildAppHandle>

export function createAppDb(path = APP_DB_PATH): AppHandle {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	return buildAppHandle(db)
}

let appHandle: AppHandle | null = null

export function getAppHandle(): AppHandle {
	appHandle ??= createAppDb()
	return appHandle
}

export function __setAppHandleForTests(handle: AppHandle | null): void {
	appHandle = handle
}

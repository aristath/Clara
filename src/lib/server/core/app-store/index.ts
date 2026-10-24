import { join } from "node:path"
import { securityFiles } from "../security-records.ts"
import { CLARA_DIR } from "../paths.ts"
import { buildPairedDevicesStore } from "../../mobile/devices.ts"
import { playbookFiles, closePlaybookFiles } from "../../playbooks/runtime-files/files.ts"
import { buildPlaybookFileStore } from "../../playbooks/runtime-files/store.ts"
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

/** A file-backed facade. Pairing never initializes execution storage. */
export function createAppStore(root = CLARA_DIR, securityRoot = root) {
	const runtimeRoot = join(root, "playbook-runtime")
	return {
		...buildPairedDevicesStore(securityFiles(securityRoot)),
		...buildPlaybookFileStore(playbookFiles(runtimeRoot, join(root, "app.sqlite"))),
		close: () => closePlaybookFiles(runtimeRoot),
	}
}
export type AppHandle = ReturnType<typeof createAppStore>
let appHandle: AppHandle | null = null
export function getAppHandle(): AppHandle {
	return (appHandle ??= createAppStore())
}
export function __setAppHandleForTests(handle: AppHandle | null): void {
	appHandle = handle
}

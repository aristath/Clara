import { randomUUID } from "node:crypto"
import { firstNonEmpty } from "@clara/shared"
import type { Database as DatabaseType } from "better-sqlite3"
import { encodeJson, mapWorkItem } from "./mappers.ts"
import type { AppStatements } from "./statements"
import type {
	WorkItem,
	WorkItemCompletion,
	WorkItemInput,
	WorkItemRow,
	WorkItemRunMode,
	WorkQueueStatus,
} from "./types"

function normalizeWorkItemRunMode(value: WorkItemInput["runMode"]): WorkItemRunMode {
	return value === "fast" || value === "deep" ? value : "balanced"
}

export function buildWorkQueueStore(db: DatabaseType, stmts: AppStatements) {
	const enqueueWorkItemTx = db.transaction((item: WorkItemInput, now: number): WorkItem => {
		const dedupeKey = firstNonEmpty(item.dedupeKey) ?? null
		if (dedupeKey) {
			const existing = stmts.getActiveWorkItemByDedupeKey.get(dedupeKey) as WorkItemRow | undefined
			if (existing) return mapWorkItem(existing)
		}
		const id = item.id ?? randomUUID()
		const inputs = Object.fromEntries(Object.entries(item.inputs ?? {}).map(([key, value]) => [key, String(value)]))
		stmts.enqueueWorkItem.run(
			id,
			item.scheduleId,
			item.playbookId,
			item.runAsUserId,
			firstNonEmpty(item.title) ?? null,
			encodeJson(inputs),
			dedupeKey,
			item.priority ?? 0,
			normalizeWorkItemRunMode(item.runMode),
			item.eligibleAt ?? now,
			now,
			now,
		)
		const row = stmts.getWorkItem.get(id) as WorkItemRow
		return mapWorkItem(row)
	})

	function enqueueWorkItem(item: WorkItemInput, now = Date.now()): WorkItem {
		return enqueueWorkItemTx(item, now)
	}

	function claimNextWorkItem(now = Date.now()): WorkItem | null {
		const row = stmts.claimNextWorkItem.get({ now }) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function getActiveWorkItemForSchedule(scheduleId: string): WorkItem | null {
		const row = stmts.getActiveWorkItemForSchedule.get(scheduleId) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function getActiveWorkItemForPlaybook(playbookId: string): WorkItem | null {
		const row = stmts.getActiveWorkItemForPlaybook.get(playbookId) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function listRunningWorkItems(): WorkItem[] {
		return (stmts.listRunningWorkItems.all() as WorkItemRow[]).map(mapWorkItem)
	}

	function getActiveWorkItemByDedupeKey(dedupeKey: string): WorkItem | null {
		const row = stmts.getActiveWorkItemByDedupeKey.get(dedupeKey) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function markWorkItemRunning(id: string, now = Date.now()): WorkItem | null {
		const row = stmts.markWorkItemRunning.get({ id, now }) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function finishWorkItem(
		id: string,
		status: Extract<WorkQueueStatus, "done" | "error" | "cancelled">,
		error: string | null = null,
		now = Date.now(),
	): WorkItem | null {
		const row = stmts.finishWorkItem.get({ id, status, error, now }) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function recoverInterruptedWorkItems(now = Date.now()): WorkItemCompletion[] {
		return stmts.recoverInterruptedWorkItems.all({ now }) as WorkItemCompletion[]
	}

	function listWorkItems(): WorkItem[] {
		return (stmts.listWorkItems.all() as WorkItemRow[]).map(mapWorkItem)
	}

	return {
		enqueueWorkItem,
		claimNextWorkItem,
		getActiveWorkItemForSchedule,
		getActiveWorkItemForPlaybook,
		listRunningWorkItems,
		getActiveWorkItemByDedupeKey,
		markWorkItemRunning,
		finishWorkItem,
		recoverInterruptedWorkItems,
		listWorkItems,
	}
}

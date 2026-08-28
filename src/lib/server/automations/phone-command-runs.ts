import type { Database as DatabaseType } from "better-sqlite3"
import {
	expirePendingPhoneDeviceCommands,
	getPhoneDeviceCommand,
	type PhoneDeviceCommand,
} from "$lib/server/phone-device/commands"
import { getAutomationStore, type AutomationRun, type AutomationStore } from "./store"

const TERMINAL_COMMAND_STATUSES = new Set(["executed", "denied", "expired", "failed", "cancelled"])

export interface AutomationPhoneCommandReconcileResult {
	expired: number
	settled: number
}

/** Settle the automation run linked to one terminal phone command. */
export function settleAutomationRunForPhoneCommand(
	commandId: string,
	store: AutomationStore = getAutomationStore(),
	db: DatabaseType = store.db,
): AutomationRun | null {
	const command = getPhoneDeviceCommand(commandId, db)
	if (!command?.automation_run_id || !TERMINAL_COMMAND_STATUSES.has(command.status)) return null
	const run = store.getRun(command.automation_run_id)
	if (!run) return null
	if (run.completedAt !== null) return run
	if (run.status !== "pending_execution") throw new Error("automation_phone_command_run_not_pending")
	if (run.devicePubkey !== command.device_pubkey || run.result?.commandId !== command.id) {
		throw new Error("automation_phone_command_link_invalid")
	}
	const result = commandResult(command)
	if (command.status === "executed") {
		return store.completeRun(run.id, "executed", result, null, command.completed_at ?? Date.now())
	}
	if (command.status === "denied") {
		return store.completeRun(run.id, "denied", result, null, command.completed_at ?? Date.now())
	}
	if (command.status === "cancelled") {
		return store.completeRun(run.id, "cancelled", result, null, command.completed_at ?? Date.now())
	}
	const error = command.status === "expired" ? "phone_command_expired" : commandFailure(command)
	return store.completeRun(run.id, "failed", result, error, command.completed_at ?? Date.now())
}

/** Expire due commands and settle every linked terminal run. Safe to call repeatedly. */
export function reconcileAutomationPhoneCommandRuns(
	now = Date.now(),
	store: AutomationStore = getAutomationStore(),
	db: DatabaseType = store.db,
): AutomationPhoneCommandReconcileResult {
	const expired = expirePendingPhoneDeviceCommands(now, db)
	const commands = db
		.prepare(
			`SELECT c.id FROM phone_device_commands c
			 JOIN automation_runs r ON r.id = c.automation_run_id
			 WHERE c.automation_run_id IS NOT NULL
			   AND c.status IN ('executed', 'denied', 'expired', 'failed', 'cancelled')
			   AND r.completed_at IS NULL
			 ORDER BY c.completed_at, c.id`,
		)
		.all() as { id: string }[]
	let settled = 0
	for (const command of commands) {
		if (settleAutomationRunForPhoneCommand(command.id, store, db)) settled += 1
	}
	return { expired, settled }
}

function commandResult(command: PhoneDeviceCommand): Record<string, unknown> {
	const raw = command.result_json ? (JSON.parse(command.result_json) as Record<string, unknown>) : {}
	return {
		commandId: command.id,
		commandStatus: command.status,
		commandCompletedAt: command.completed_at,
		commandCompletedBy: command.completed_by,
		commandResult: {
			message: typeof raw.message === "string" ? raw.message : null,
			observationId: typeof raw.observation_id === "string" ? raw.observation_id : null,
			healthRecordId: typeof raw.health_record_id === "string" ? raw.health_record_id : null,
			clipboardContentReturned: typeof raw.clipboard_text === "string",
		},
	}
}

function commandFailure(command: PhoneDeviceCommand): string {
	if (!command.result_json) return "phone_command_failed"
	try {
		const result = JSON.parse(command.result_json) as Record<string, unknown>
		return typeof result.message === "string" && result.message.trim()
			? result.message.trim().slice(0, 1_000)
			: "phone_command_failed"
	} catch {
		return "phone_command_failed"
	}
}

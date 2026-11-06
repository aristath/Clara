import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { AutomationStorageError } from "../automations/files"
import { getAutomationStore, type AutomationRule, type AutomationRun, type AutomationStore } from "../automations/store"
import { executeDomainTool } from "../core/domain-tools.ts"
import { domainObservations, domainQuery } from "../core/domain-client.ts"
import { automationApplicationQuery } from "../core/agenda-engine"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"

type PublicRule = Pick<AutomationRule, "id" | "name" | "enabled" | "trigger" | "action" | "authority" | "revision"> & {
	cooldown_minutes: number
	retention_days: number
	created_by: string
	created_at: number
	updated_at: number
	archived_at: number | null
	last_fired_at: number | null
}
type PublicRun = Pick<AutomationRun, "id" | "authority" | "status" | "result" | "error"> & {
	rule_id: string
	rule_name: string
	rule_revision: number
	trigger_event_id: string
	trigger_kind: AutomationRun["triggerKind"]
	created_at: number
	completed_at: number | null
}

function application<T>(op: string, args: object, store = getAutomationStore()): T {
	const scope = store.files.runtimeContext()
	const change = ["add", "change", "archive"].includes(op)
	const invoke = () => {
		let reply
		try {
			reply = automationApplicationQuery<T>({ op, args, scope, now: Date.now() })
		} catch (error) {
			throw new AutomationStorageError(error instanceof Error ? error.message : String(error), { cause: error })
		}
		if (reply.error !== undefined) {
			let cause: Error | undefined
			for (const message of [...(reply.causes ?? [])].reverse()) cause = new Error(message, { cause })
			if (reply.code !== "automation_domain") throw new AutomationStorageError(reply.error, { cause })
			throw Object.assign(new Error(reply.error, { cause }), { code: reply.code })
		}
		return reply.result
	}
	// The existing host retains the native prepared frame and accepted result;
	// application validation, domain calls and projections belong to Go.
	const result = change ? store.files.atomic(invoke) : invoke()
	if (change) requestAutomationScheduleRefresh()
	return result
}

export const getAutomation = (id: unknown, store?: AutomationStore) => application<PublicRule>("get", { id }, store)
// eslint-disable-next-line @typescript-eslint/require-await -- Preserve asynchronous validation errors for existing callers.
export async function addAutomation(args: object, store?: AutomationStore) {
	return application<PublicRule>("add", args, store)
}
// eslint-disable-next-line @typescript-eslint/require-await -- Preserve asynchronous validation errors for existing callers.
export async function changeAutomation(args: object, store?: AutomationStore) {
	return application<PublicRule>("change", args, store)
}
export const archiveAutomation = (args: object, store?: AutomationStore) =>
	application<PublicRule>("archive", args, store)
export const queryAutomations = (args: object, store?: AutomationStore) =>
	application<PublicRule[]>("query", args, store)
export const automationHistory = (args: object, store?: AutomationStore) =>
	application<PublicRun[]>("history", args, store)
export const openAutomationRuns = (args: object = {}, store?: AutomationStore) =>
	application<PublicRun[]>("open-runs", args, store)

export function publicAutomationRun(run: AutomationRun): PublicRun {
	const reply = domainQuery<PublicRun>({ domain: "automation-application", op: "public-run", run })
	if (reply.error !== undefined) throw new Error(reply.error)
	return reply.result
}

export const automationTools: BuiltinTool[] = ["add", "change", "archive", "query", "history"].map((op) => ({
	name: `automation_${op}`,
	get definition() {
		return builtinToolDefinition(this.name)
	},
	async execute(args, ctx) {
		return await executeDomainTool(`automation_${op}`, args, ctx, {
			scope: getAutomationStore().files.runtimeContext(),
			agenda: domainObservations().agenda,
		})
	},
}))

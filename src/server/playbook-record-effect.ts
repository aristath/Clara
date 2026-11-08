import { getAppHandle, type AppHandle } from "$lib/server/core/app-store"
import { persistPlaybookChange } from "$lib/server/playbooks/runtime-files/files"

type RecordMethod =
	| "getPlaybookRun"
	| "listPlaybookRunEvents"
	| "prepareExecutionResume"
	| "updatePlaybookRun"
	| "appendPlaybookRunEvent"
	| "recordExecutionEvent"
	| "prepareNestedExecution"
	| "getPlaybookRunOutput"
export type PlaybookRecordOperation = {
	[K in RecordMethod]: { method: K; args: Parameters<AppHandle[K]> }
}[RecordMethod]

/** Temporary data transport to the existing single Go store owner. The native
 * execution host supplies operations, their identities and all lifecycle policy.
 * JobProviderCalls retains the reply before a lost transport can repeat a write.
 */
export async function playbookRecordEffect(operations: PlaybookRecordOperation[]): Promise<unknown[]> {
	const app = getAppHandle()
	return persistPlaybookChange(() =>
		app.withPlaybookTransaction(() =>
			operations.map((operation) => {
				switch (operation.method) {
					case "getPlaybookRun":
						return app.getPlaybookRun(...operation.args)
					case "listPlaybookRunEvents":
						return app.listPlaybookRunEvents(...operation.args)
					case "prepareExecutionResume":
						return app.prepareExecutionResume(...operation.args)
					case "updatePlaybookRun":
						return app.updatePlaybookRun(...operation.args)
					case "appendPlaybookRunEvent":
						return app.appendPlaybookRunEvent(...operation.args)
					case "recordExecutionEvent":
						return app.recordExecutionEvent(...operation.args)
					case "prepareNestedExecution":
						return app.prepareNestedExecution(...operation.args)
					case "getPlaybookRunOutput":
						return app.getPlaybookRunOutput(...operation.args)
					default:
						throw new Error("Unknown playbook record operation")
				}
			}),
		),
	)
}

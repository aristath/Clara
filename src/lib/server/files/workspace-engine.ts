import { setTimeout as sleep } from "node:timers/promises"
import { join } from "node:path"
import { appRoot } from "../core/app-root.ts"
import { createGoQuery } from "../core/go-engine.ts"

export const workspaceQuery = createGoQuery(
	() => join(appRoot(), ".bin", "workspace-files"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)

/** Retain the prepared mutation across a worker loss or incomplete flush. */
export async function workspaceRequest<T>(request: Record<string, unknown>): Promise<T> {
	let recovering = false
	for (;;) {
		try {
			return await workspaceQuery.async<T>(request)
		} catch (error) {
			// decodeGoReply marks native replies with an errno property, including
			// application errors without a syscall errno. Each asynchronous operation
			// is read-only, idempotent, or guarded by its retained mutation snapshot.
			if (
				!(error instanceof Error) ||
				(Object.hasOwn(error, "errno") && !(error as Error & { published?: boolean }).published)
			)
				throw error
			if (!recovering)
				console.warn(
					`Workspace ${String(request.op)} interrupted; checking its outcome after reconnecting.`,
					error,
				)
			recovering = true
			request.recovering = true
			await sleep(250)
		}
	}
}

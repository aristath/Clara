import { randomUUID } from "node:crypto"
import { GoTransportError } from "../core/go-engine"
import { automationQueryAsync } from "./engine"
import { AutomationStorageError, automationFiles } from "./files"
import { forAutomationUsers } from "./users"
import { refreshClaraAutomationEventBridges } from "./clara-events"
import { runWithUserContext, DEFAULT_USER_ID } from "../core/users"
import { USERS_DIR } from "../core/paths"
import type { AutomationActionDependencies, AutomationAskInput } from "./evaluator"
import type { UserNotificationInput } from "../notifications/system-channel"
import type { TodoItemInput, TodoMutationContext } from "../todos/store"

interface Callback {
	id: string
	kind: "notify" | "todo_create" | "ask_clara" | "users"
	input: Record<string, unknown>
	scope: Record<string, unknown>
}
interface HostedCallback {
	request: Callback
	saved: Promise<void>
}

// All callers share the same native owner. Its replacement must know about live
// Core callbacks from foreground requests as well as the background runtime.
const callbacks = new Map<string, HostedCallback>()
const retry = () => new Promise<void>((resolve) => setTimeout(resolve, 3000))

function host(request: Callback, deps: AutomationActionDependencies): HostedCallback {
	const userId = typeof request.scope.userId === "string" ? request.scope.userId : deps.store.userId
	const saved = runWithUserContext(userId, async () => {
		let returned: Record<string, unknown>
		try {
			let value: unknown
			if (request.kind === "notify") value = await deps.notify(request.input as unknown as UserNotificationInput)
			else if (request.kind === "todo_create")
				value = await deps.createTodo(
					request.input.input as TodoItemInput,
					request.input.context as TodoMutationContext,
				)
			else if (request.kind === "ask_clara")
				value = await deps.askClara(request.input as unknown as AutomationAskInput)
			else if (request.kind === "users") {
				refreshClaraAutomationEventBridges()
				value = forAutomationUsers((store) => ({ ...store.files.runtimeContext(), userId: store.userId }))
			} else throw new Error("Unknown automation integration")
			returned = { ...request.scope, id: request.id, value }
		} catch (error) {
			returned = {
				...request.scope,
				id: request.id,
				error: error instanceof Error ? error.message : String(error),
			}
		}
		let reported = false
		for (;;) {
			try {
				await automationFiles(String(request.scope.directory)).queryAsync("executionReturn", returned)
				callbacks.delete(request.id)
				return
			} catch (error) {
				if (!reported)
					console.warn(
						"Automation callback result retained; save will retry",
						request.id.replaceAll("\0", ":"),
						error,
					)
				reported = true
				await retry()
			}
		}
	})
	return { request, saved }
}

/** Core invokes integrations; the owning Go process coordinates their execution. */
export async function executeAutomation<T>(
	op: string,
	args: Record<string, unknown>,
	deps: AutomationActionDependencies,
	fixedClock?: () => number,
	stopSignal?: AbortSignal,
): Promise<T> {
	const callbackScope = randomUUID()
	const tasks = new Set<Promise<void>>()
	async function attempt(resumeInterrupted: boolean): Promise<T> {
		if (stopSignal?.aborted) return undefined as T
		let active = true
		const result = deps.store.files.queryAsync<T>(
			resumeInterrupted && op === "executionApprove" ? "executionResume" : op,
			{
				...(op === "executionRuntime" ? { usersDirectory: USERS_DIR, defaultUserId: DEFAULT_USER_ID } : {}),
				...args,
				callbackScope,
				resumeInterrupted,
				heldCallbacks: [...callbacks.values()].map(({ request }) => ({ id: request.id, scope: request.scope })),
				...(fixedClock ? { now: fixedClock() } : {}),
			},
		)
		const pump = (async () => {
			while (active) {
				const requests = await automationQueryAsync<Callback[]>({ op: "executionCallbacks", callbackScope })
				for (const request of requests) {
					if (callbacks.has(request.id)) continue
					const callback = host(request, deps)
					callbacks.set(request.id, callback)
					tasks.add(callback.saved)
					void callback.saved.finally(() => tasks.delete(callback.saved))
				}
			}
		})()
		try {
			return await Promise.race([result, pump.then(() => result)])
		} finally {
			active = false
			await automationQueryAsync({ op: "executionStop", callbackScope }).catch(() => undefined)
			await pump.catch(() => undefined)
		}
	}
	try {
		for (let interrupted = false; ; interrupted = true) {
			try {
				return await attempt(interrupted)
			} catch (error) {
				if (!(error instanceof AutomationStorageError) && !(error instanceof GoTransportError)) throw error
				await retry()
			}
		}
	} finally {
		await Promise.allSettled([...tasks])
	}
}

import { domainQueryAsync } from "../core/domain-client"

let starting: Promise<unknown> | undefined

/** The execution host announces its lifetime; Go owns delivery and recovery. */
export function startPushDelivery(): void {
	starting ??= domainQueryAsync({ domain: "notification-runtime", command: "start" }).catch((error: unknown) =>
		console.warn("Notification owner could not start:", error),
	)
}

export async function stopPushDelivery(): Promise<void> {
	if (!starting) return
	await starting
	await domainQueryAsync({ domain: "notification-runtime", command: "stop" })
	starting = undefined
}

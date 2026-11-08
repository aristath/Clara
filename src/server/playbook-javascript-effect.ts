import { openNativeProcess } from "$lib/server/integrations/process-runtime"

type Control = (command: Record<string, unknown>) => unknown

/** The physical-call owner retains this process and its unanswered callbacks.
 * Frames containing JS values remain opaque strings between the two Go owners.
 */
export async function playbookJavascript(
	request: Record<string, unknown>,
	executable: string,
	signal: AbortSignal,
	publish: (event: unknown) => void | Promise<void>,
	register: (control: Control) => void,
) {
	signal.throwIfAborted()
	const native = openNativeProcess(request, executable, ["--javascript-playbook"])
	const calls = new Map<
		string,
		{ data: string; prepared?: Promise<string>; resolve?: (data: string) => void; reject?: (error: Error) => void }
	>()
	let disconnected = false
	const send = (command: Record<string, unknown>) => {
		if (disconnected) throw Object.assign(new Error("JavaScript process disconnected"), { outcomeUnknown: true })
		// A false write result means backpressure, not rejection. The pipe owns it.
		native.send(command)
	}
	register((command) => {
		if (command.type === "observe") return [...calls.values()].map((call) => call.data)
		const id = String(command.id),
			call = calls.get(id)
		if (!call) return null
		if (command.type === "prepare") {
			return (call.prepared ??= new Promise<string>((resolve, reject) => {
				call.resolve = resolve
				call.reject = reject
				send(command)
			}))
		}
		if (command.type === "return") {
			send(command)
			calls.delete(id)
			return null
		}
		throw new Error("Unknown JavaScript callback control")
	})
	// Start reading first: the initial invocation must precede any cancellation.
	let next = native.events.next()
	const abort = () => native.send({ type: "cancel" })
	signal.addEventListener("abort", abort, { once: true })
	if (signal.aborted) abort()
	try {
		for (;;) {
			const item = await next
			if (item.done) break
			const event = item.value
			if (event.type === "call") {
				const { id } = JSON.parse(event.data!) as { id: string }
				calls.set(id, { data: event.data! })
			} else if (event.type === "prepared") {
				const { id } = JSON.parse(event.data!) as { id: string }
				calls.get(id)?.resolve?.(event.data!)
			} else if (event.type === "callback-cancelled") {
				const { id } = JSON.parse(event.data!) as { id: string }
				const call = calls.get(id)
				if (call) call.data = JSON.stringify({ ...JSON.parse(call.data), cancelled: true })
			} else if (event.type === "output") await publish(event)
			else if (event.type === "result") return event.data
			next = native.events.next()
		}
		throw Object.assign(new Error("JavaScript process ended without its result"), { outcomeUnknown: true })
	} finally {
		disconnected = true
		for (const call of calls.values())
			call.reject?.(
				Object.assign(new Error("JavaScript callback preparation disconnected"), { outcomeUnknown: true }),
			)
		signal.removeEventListener("abort", abort)
		native.close()
		await native.events.return(undefined)
	}
}

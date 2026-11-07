import { errorMessage } from "@clara/shared"
import { acknowledgeTool, type ToolPublication } from "../tools/registry"
import { interpretationCallAsync } from "./interpretation-engine"
import { persistPlaybookChange } from "./runtime-files/files"
import { createStepControl, type StepControl } from "./step-control"
import type { ExecutionEvent, ExecutionStep } from "./execution-types"

export interface ExecutionCall {
	kind: "call"
	id: number
	parents: number[]
	control: string
	operation: "step" | "condition" | "loop-source"
	input: {
		outputs?: Record<string, string>
		items?: string[]
		question?: string
		context?: string
		path?: string
	}
	path: string
	dispatched?: boolean
	publications?: ToolPublication[]
}
type Command =
	| ExecutionCall
	| { kind: "event"; event: ExecutionEvent; stopFrames: number[]; syntax?: string }
	| { kind: "enter"; id: string; parent: string; step: ExecutionStep }
	| { kind: "leave"; id: string }
	| { kind: "wait" }
	| { kind: "done"; cancelled?: boolean }
interface Transition {
	state: Record<string, unknown>
	command: Command
}
interface HostedControl {
	control: StepControl
	step: ExecutionStep
	parentSignal: AbortSignal
	settle: () => void
	publications: ToolPublication[]
}
type Input =
	| { id: number; value?: string; error?: string; cancelled?: boolean; stopped?: boolean; notDispatched?: boolean }
	| { controlError: string; error: string }
type Message = { event: ExecutionEvent; acknowledge: () => void } | { input: Input }

function transition<T>(op: string, args: unknown[]): Promise<T> {
	return persistPlaybookChange(() => interpretationCallAsync<T>(op, args))
}

export async function* driveExecution(
	input: Record<string, unknown>,
	parentSignal: AbortSignal | undefined,
	execute: (call: ExecutionCall, step: ExecutionStep, control: StepControl) => AsyncGenerator<ExecutionEvent, string>,
): AsyncGenerator<ExecutionEvent> {
	let state = await transition<Record<string, unknown>>("execution-start", [input])
	const controller = new AbortController()
	const signal = controller.signal
	const forwardAbort = () => controller.abort(parentSignal?.reason)
	if (parentSignal?.aborted) forwardAbort()
	else parentSignal?.addEventListener("abort", forwardAbort, { once: true })
	let finished = false
	const controls = new Map<string, HostedControl>(),
		tasks = new Set<Promise<void>>(),
		stoppedFrames = new Set<number>(),
		acknowledgements = new Set<() => void>(),
		messages: Message[] = []
	let closed = false
	let wake: (() => void) | undefined
	const push = (message: Message) => {
		messages.push(message)
		wake?.()
		wake = undefined
	}
	const abort = () => {
		wake?.()
		wake = undefined
	}
	signal.addEventListener("abort", abort)
	const launch = (call: ExecutionCall) => {
		const hosted = controls.get(call.control)
		if (!hosted) throw new Error("Playbook integration has no active step control")
		call.publications = hosted.publications
		const task = (async () => {
			try {
				const gen = execute(call, hosted.step, hosted.control)
				let result = await gen.next()
				while (!result.done) {
					if (closed) break
					const event =
						call.path && result.value.type !== "done"
							? { ...result.value, loopPath: call.path }
							: result.value
					await new Promise<void>((resolve) => {
						const acknowledge = () => {
							acknowledgements.delete(acknowledge)
							resolve()
						}
						acknowledgements.add(acknowledge)
						push({ event, acknowledge })
					})
					if (closed) break
					if (call.parents.some((id) => stoppedFrames.has(id))) {
						await gen.return("")
						push({
							input: { id: call.id, value: "", stopped: true, notDispatched: call.dispatched === false },
						})
						return
					}
					result = await gen.next()
				}
				if (!result.done) {
					await gen.return("")
					if (call.dispatched === false) push({ input: { id: call.id, notDispatched: true } })
					return
				}
				push({ input: { id: call.id, value: result.value } })
			} catch (error) {
				push({
					input: {
						id: call.id,
						error: errorMessage(error),
						cancelled: hosted.parentSignal.aborted,
						notDispatched: call.dispatched === false,
					},
				})
			}
		})()
		tasks.add(task)
		void task.finally(() => tasks.delete(task))
	}
	const drain = async () => {
		closed = true
		for (const acknowledge of acknowledgements) acknowledge()
		for (const hosted of controls.values()) {
			hosted.control.clear()
			hosted.settle()
		}
		await Promise.allSettled([...tasks])
		while (messages.length) {
			const message = messages.shift()!
			if ("input" in message && "id" in message.input) {
				state = (await transition<Transition>("execution-next", [state, { ...message.input, aborted: true }]))
					.state
			}
		}
	}
	try {
		let reply: Input | undefined
		for (;;) {
			if (messages.length) {
				const message = messages.shift()!
				if ("event" in message) {
					yield message.event
					message.acknowledge()
					continue
				}
				reply = message.input
			}
			const result = await transition<Transition>("execution-next", [
				state,
				{ ...reply, aborted: signal.aborted },
			])
			state = result.state
			reply = undefined
			const command = result.command
			switch (command.kind) {
				case "event":
					for (const id of command.stopFrames) stoppedFrames.add(id)
					if (command.syntax !== undefined && command.event.type === "node:error") {
						try {
							JSON.parse(command.syntax)
						} catch (error) {
							command.event.error = errorMessage(error)
						}
					}
					yield command.event
					break
				case "enter": {
					const parentSignal = controls.get(command.parent)?.control.signal ?? signal
					const control = createStepControl(command.step, parentSignal)
					let settle: () => void = () => undefined
					if (["loop", "condition", "until"].includes(command.step.type)) {
						const lifetime = new Promise<void>((resolve) => {
							settle = resolve
						})
						void control
							.wait(lifetime)
							.catch((error) => push({ input: { controlError: command.id, error: errorMessage(error) } }))
					}
					controls.set(command.id, { control, step: command.step, parentSignal, settle, publications: [] })
					break
				}
				case "leave": {
					const hosted = controls.get(command.id)
					hosted?.control.clear()
					hosted?.settle()
					// The consumer persisted the preceding node completion/error
					// before resuming this generator. Unpublished drain never ACKs.
					if (hosted?.publications.length) {
						const publication = Promise.all(
							hosted.publications.map((receipt) => acknowledgeTool(receipt)),
						).then(() => undefined)
						tasks.add(publication)
						void publication
							.finally(() => tasks.delete(publication))
							.catch((error: unknown) =>
								console.warn("Playbook output was saved; tool acknowledgement needs recovery:", error),
							)
					}
					controls.delete(command.id)
					break
				}
				case "call":
					if (signal.aborted) push({ input: { id: command.id, notDispatched: true } })
					else launch(command)
					break
				case "wait":
					if (!messages.length && !signal.aborted)
						await new Promise<void>((resolve) => {
							wake = resolve
						})
					break
				case "done":
					if (command.cancelled) {
						await drain()
					}
					finished = true
					yield command.cancelled ? { type: "cancelled" } : { type: "done" }
					return
			}
		}
	} finally {
		parentSignal?.removeEventListener("abort", forwardAbort)
		if (!finished) controller.abort(new Error("Playbook execution closed"))
		signal.removeEventListener("abort", abort)
		await drain()
	}
}

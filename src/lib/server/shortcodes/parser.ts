import type { ShortcodePlan } from "./runtime"
import { randomUUID } from "node:crypto"
import type { RecipeSnapshot } from "./recipes"
import { shortcodeCall, shortcodeRequest, shortcodeQuery } from "./engine.ts"

export interface ShortcodeInvocation extends RecipeSnapshot {
	raw: string
	content: string
	props: Record<string, unknown>
	notes: string[]
	offset: number
	error?: string
}
type Step = { kind: "push"; text: string } | { kind: "finish"; normal: boolean }
type Event = { type: "text"; text: string } | { type: "invoke"; value: ShortcodeInvocation; plan?: ShortcodePlan }
interface Parsed {
	events: Event[]
	source: string
	missing?: boolean
}

/** Native XML recovery must not reinterpret runtime data, even in literal examples. */
export function withoutRuntimeObservations(text: string): string {
	return shortcodeCall("strip-observations", [text])
}

/** Consumes only newly generated text. Never parse stored messages for actions.
 * Acknowledged input is retained for native worker recovery; replayed events
 * never reach the application callbacks. Ordinary chunks send only new input. */
export class ShortcodeParser {
	sourceText = ""
	private readonly id = randomUUID()
	private readonly recipes: RecipeSnapshot[]
	private readonly history: Step[] = []
	private pending: Promise<void> = Promise.resolve()
	private ending?: Promise<void>
	private stopped = false
	private closing?: Promise<void>
	constructor(
		recipes: readonly RecipeSnapshot[],
		private readonly emit: (text: string) => void,
		private readonly invoke: (value: ShortcodeInvocation, plan?: ShortcodePlan) => void,
		private readonly execution?: {
			run: { id: string; assistantMessageId: number | string }
			requestIndex: number
			generationAttempt: number
		},
	) {
		this.recipes = structuredClone([...recipes])
		this.execution = structuredClone(execution)
	}
	push(text: string): Promise<void> {
		if (this.stopped) return Promise.reject(new Error("Shortcode parser already finished"))
		return this.enqueue({ kind: "push", text })
	}
	finish(normal = true): Promise<void> {
		if (this.ending) return this.ending
		if (this.stopped) return Promise.resolve()
		this.stopped = true
		this.ending = this.enqueue({ kind: "finish", normal }).finally(() => this.close())
		return this.ending
	}
	close(): Promise<void> {
		this.stopped = true
		this.closing ??= this.pending
			.catch(() => undefined)
			.then(async () => {
				// A disconnected owner has already lost its instances. Closing needs no
				// recovery loop and must not hold up cancellation or shutdown.
				await shortcodeQuery
					.async({ op: "parser-close", parser: this.id })
					.catch((error) => console.warn("Could not close shortcode parser:", error))
				this.history.length = 0
				this.recipes.length = 0
			})
		return this.closing
	}

	private enqueue(step: Step): Promise<void> {
		const pending = this.pending.then(async () => {
			const request: Record<string, unknown> = {
				op: "parser-step",
				parser: this.id,
				sequence: this.history.length,
				step,
				execution: this.execution,
			}
			if (!this.history.length) request.recipes = this.recipes
			let reply = await shortcodeRequest<Parsed>(request)
			while (reply.missing) {
				request.recipes = this.recipes
				request.history = this.history
				reply = await shortcodeRequest<Parsed>(request)
			}
			this.history.push(step)
			this.sourceText += reply.source
			for (const event of reply.events) {
				if (event.type === "text") this.emit(event.text)
				else this.invoke(event.value, event.plan)
			}
		})
		this.pending = pending
		return pending
	}
}

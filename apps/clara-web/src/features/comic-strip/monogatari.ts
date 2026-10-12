import bundleUrl from "../../../vendor/monogatari/monogatari-2.8.0.min.js?url"

interface StoryAction {
	apply(): Promise<void>
	didApply(): Promise<{ advance: boolean }>
}
interface ActionClass {
	new (statement: Record<string, unknown>): StoryAction
	id: string
	matchObject(statement: Record<string, unknown>): boolean
}
export interface StoryEngine {
	actions(): { id: string }[]
	components(): { tag: string }[]
	unregisterAction(id: string): void
	unregisterComponent(tag: string): void
	registerAction(action: ActionClass): void
	settings(settings: Record<string, unknown>): void
	script(script: Record<string, unknown>): void
	state(state: { step: number; label?: string }): void
	init(selector: string): Promise<void>
	run(statement: Record<string, unknown>): Promise<unknown>
	next(): Promise<void>
}
interface BrowserMonogatari {
	default: StoryEngine
	Action: ActionClass
}
/** The upstream singleton and component registry live in this frame, never the React window. */
export async function loadMonogatari(): Promise<BrowserMonogatari> {
	await new Promise<void>((resolve, reject) => {
		const script = document.createElement("script")
		script.src = bundleUrl
		script.onload = () => resolve()
		script.onerror = () => reject(new Error("Could not load the story player. Reload to try again."))
		document.head.append(script)
	})
	return (window as unknown as { Monogatari: BrowserMonogatari }).Monogatari
}

import { MantineProvider } from "@mantine/core"
import type { ReactNode } from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

/**
 * Minimal jsdom render harness for ui-layer tests. The repo has no
 * @testing-library/react, so components are mounted manually with
 * createRoot + act, wrapped in MantineProvider, with the matchMedia /
 * ResizeObserver stubs Mantine needs in jsdom.
 */

let stubsInstalled = false

function installDomStubs() {
	;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
	if (stubsInstalled) return
	stubsInstalled = true
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		value: (query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener() {
				/* no-op: matchMedia stub */
			},
			removeListener() {
				/* no-op: matchMedia stub */
			},
			addEventListener() {
				/* no-op: matchMedia stub */
			},
			removeEventListener() {
				/* no-op: matchMedia stub */
			},
			dispatchEvent() {
				return false
			},
		}),
	})
	class TestResizeObserver {
		observe() {
			/* no-op: ResizeObserver stub */
		}
		unobserve() {
			/* no-op: ResizeObserver stub */
		}
		disconnect() {
			/* no-op: ResizeObserver stub */
		}
	}
	Object.defineProperty(window, "ResizeObserver", { writable: true, value: TestResizeObserver })
	Object.defineProperty(globalThis, "ResizeObserver", { writable: true, value: TestResizeObserver })
	// Mantine's autosize Textarea listens on document.fonts, which jsdom omits.
	if (!document.fonts) {
		Object.defineProperty(document, "fonts", {
			writable: true,
			value: {
				addEventListener() {
					/* no-op: document.fonts stub */
				},
				removeEventListener() {
					/* no-op: document.fonts stub */
				},
				ready: Promise.resolve(),
			},
		})
	}
}

export interface RenderResult {
	container: HTMLElement
	unmount: () => void
}

export async function renderUi(ui: ReactNode): Promise<RenderResult> {
	installDomStubs()
	const container = document.createElement("div")
	document.body.append(container)
	const root: Root = createRoot(container)
	// eslint-disable-next-line @typescript-eslint/await-thenable -- React act() returns a thenable at runtime that must be awaited to flush effects
	await act(() => {
		root.render(<MantineProvider>{ui}</MantineProvider>)
	})
	await act(async () => {
		await Promise.resolve()
	})
	return {
		container,
		unmount() {
			act(() => root.unmount())
			container.remove()
		},
	}
}

// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	background: undefined as ((payload: { data: Record<string, string> }) => Promise<void>) | undefined,
	show: vi.fn(),
	open: vi.fn(),
}))
vi.mock("../../../../data/firebase.json", () => ({
	default: { web: { apiKey: "INVALID_FIXTURE", appId: "INVALID_FIXTURE", projectId: "fixture.invalid", messagingSenderId: "INVALID_FIXTURE" } },
}))
vi.mock("firebase/app", () => ({ initializeApp: () => ({}) }))
vi.mock("firebase/messaging/sw", () => ({
	getMessaging: () => ({}),
	onBackgroundMessage: (_messaging: unknown, handler: typeof mocks.background) => {
		mocks.background = handler
	},
}))
import { startNotificationWorker } from "./worker-runtime.js"
let click:
	| ((event: {
			stopImmediatePropagation: () => void
			notification: { close: () => void }
			waitUntil: (promise: Promise<void>) => void
	  }) => void)
	| undefined
beforeEach(() => {
	vi.clearAllMocks()
	vi.stubGlobal("addEventListener", (_event: string, handler: typeof click) => {
		click = handler
	})
	vi.stubGlobal("registration", { showNotification: mocks.show })
	vi.stubGlobal("clients", { openWindow: mocks.open })
	mocks.open.mockResolvedValue(null)
	mocks.show.mockResolvedValue(undefined)
})
afterEach(() => vi.unstubAllGlobals())
it.each(["/chat?session=system_notifications", "/app/chat?session=system_notifications"])(
	"opens the saved conversation in the correct UI: %s",
	async (path) => {
		startNotificationWorker(path)
		let pending: Promise<void> | undefined
		const close = vi.fn(),
			stop = vi.fn()
		click!({
			stopImmediatePropagation: stop,
			notification: { close },
			waitUntil: (promise) => {
				pending = promise
			},
		})
		await pending
		expect(mocks.open).toHaveBeenCalledWith(new URL(path, location.origin).href)
		expect(stop).toHaveBeenCalledOnce()
		expect(close).toHaveBeenCalledOnce()
	},
)
it("verifies the current installation binding before displaying a generic background alert", async () => {
	const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ active: false })))
	vi.stubGlobal("fetch", fetcher)
	startNotificationWorker("/chat?session=system_notifications")
	await mocks.background!({ data: { id: "installation", binding: "binding", tag: "notice" } })
	expect(mocks.show).not.toHaveBeenCalled()
	fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ active: true })))
	await mocks.background!({ data: { id: "installation", binding: "binding", tag: "notice" } })
	expect(fetcher).toHaveBeenCalledWith("/api/push/subscriptions?id=installation&binding=binding", {
		credentials: "same-origin",
		cache: "no-store",
	})
	expect(mocks.show).toHaveBeenCalledWith("Clara", {
		body: "You have a new notification in Clara.",
		tag: "notice",
		icon: "/favicon.svg",
	})
})

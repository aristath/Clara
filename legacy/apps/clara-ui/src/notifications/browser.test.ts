// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	registered: undefined as ((fid: string) => void) | undefined,
	message: undefined as ((message: { data: Record<string, string> }) => void) | undefined,
	register: vi.fn(),
	unregister: vi.fn(),
	off: vi.fn(),
	show: vi.fn(),
	workerRegister: vi.fn(),
}))
vi.mock("firebase/app", () => ({ initializeApp: () => ({}), getApps: () => [{ name: "clara-push" }] }))
vi.mock("firebase/messaging", () => ({
	getMessaging: () => ({}),
	isSupported: () => Promise.resolve(true),
	onRegistered: (_: unknown, callback: (fid: string) => void) => {
		mocks.registered = callback
		return mocks.off
	},
	onMessage: (_: unknown, callback: typeof mocks.message) => {
		mocks.message = callback
		return mocks.off
	},
	register: mocks.register,
	unregister: mocks.unregister,
}))
import { browserPushEnabled, enableBrowserPush, disableBrowserPush, syncBrowserPush } from "./browser.js"

let requestPermission: ReturnType<typeof vi.fn>
let fetcher: ReturnType<typeof vi.fn<(path: string, init?: RequestInit) => Promise<Response>>>
beforeEach(() => {
	vi.clearAllMocks()
	localStorage.clear()
	requestPermission = vi.fn().mockResolvedValue("granted")
	vi.stubGlobal("Notification", { permission: "granted", requestPermission })
	vi.stubGlobal("isSecureContext", true)
	Object.defineProperty(navigator, "serviceWorker", {
		configurable: true,
		value: {
			register: mocks.workerRegister.mockResolvedValue({ showNotification: mocks.show }),
			ready: Promise.resolve({}),
		},
	})
	fetcher = vi
		.fn<(path: string, init?: RequestInit) => Promise<Response>>()
		.mockImplementation((path: string) =>
			Promise.resolve(
				new Response(
					JSON.stringify(
						path === "/api/push/config"
							? { ready: true, web: { projectId: "project" }, vapidKey: "public-key" }
							: { active: true },
					),
					{ status: 200 },
				),
			),
		)
	vi.stubGlobal("fetch", fetcher)
	mocks.register.mockImplementation(() => {
		mocks.registered?.("firebase_installation_1")
		return Promise.resolve()
	})
	mocks.unregister.mockResolvedValue(undefined)
	mocks.show.mockResolvedValue(undefined)
})
it("registers the native UI worker with the scope that controls /chat", async () => {
	await enableBrowserPush("one")
	expect(mocks.workerRegister).toHaveBeenCalledWith("/generated/firebase-messaging-sw.min.js", {
		scope: "/",
		type: "module",
	})
	expect(browserPushEnabled("one")).toBe(true)
})
afterEach(() => vi.unstubAllGlobals())

it("registers an FID after explicit permission and retains consent only after Core saves it", async () => {
	await enableBrowserPush("one")
	expect(requestPermission).toHaveBeenCalledOnce()
	expect(mocks.register).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vapidKey: "public-key" }))
	expect(
		JSON.parse(
			fetcher.mock.calls.find(
				([path, init]) => path === "/api/push/subscriptions" && init?.method === "POST",
			)![1]!.body as string,
		),
	).toMatchObject({ fid: "firebase_installation_1", platform: "web" })
	expect(browserPushEnabled("one")).toBe(true)
	expect(browserPushEnabled("two")).toBe(false)
})
it("does not register or claim success when permission is denied or Core is unavailable", async () => {
	requestPermission.mockResolvedValueOnce("denied")
	await expect(enableBrowserPush("one")).rejects.toThrow("blocked")
	expect(fetcher).not.toHaveBeenCalled()
	fetcher.mockImplementation((path: string) =>
		Promise.resolve(
			new Response(
				path === "/api/push/config" ? JSON.stringify({ ready: true, web: {}, vapidKey: "key" }) : "offline",
				{ status: path === "/api/push/config" ? 200 : 503 },
			),
		),
	)
	await expect(enableBrowserPush("one")).rejects.toThrow("Could not save")
	expect(browserPushEnabled("one")).toBe(false)
})
it("renews granted registrations without showing another permission prompt", async () => {
	await syncBrowserPush("one")
	expect(requestPermission).not.toHaveBeenCalled()
	expect(mocks.register).toHaveBeenCalledOnce()
})
it("checks the current session before displaying a foreground push and stops after disabling", async () => {
	await enableBrowserPush("one")
	fetcher.mockResolvedValue(new Response(JSON.stringify({ active: false })))
	mocks.message?.({ data: { id: "id", binding: "old", tag: "clara-1" } })
	await vi.waitFor(() => expect(fetcher.mock.calls.at(-1)![0]).toContain("binding=old"))
	expect(mocks.show).not.toHaveBeenCalled()
	fetcher.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ active: true }))))
	mocks.message?.({ data: { id: "id", binding: "current", tag: "clara-2" } })
	await vi.waitFor(() =>
		expect(mocks.show).toHaveBeenCalledWith("Clara", expect.objectContaining({ tag: "clara-2" })),
	)
	await disableBrowserPush("one")
	expect(browserPushEnabled("one")).toBe(false)
	expect(mocks.unregister).toHaveBeenCalledOnce()
})

it("does not display a delayed foreground alert after notifications were disabled", async () => {
	await enableBrowserPush("one")
	let release: (value: Response) => void
	fetcher.mockImplementation((path) =>
		path.includes("?id=")
			? new Promise<Response>((resolve) => (release = resolve))
			: Promise.resolve(new Response(JSON.stringify({ ok: true }))),
	)
	mocks.message?.({ data: { id: "id", binding: "current", tag: "delayed" } })
	await disableBrowserPush("one")
	release!(new Response(JSON.stringify({ active: true })))
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(mocks.show).not.toHaveBeenCalled()
})

it("does not display a delayed foreground alert after browser permission was revoked", async () => {
	await enableBrowserPush("one")
	let release: (value: Response) => void
	fetcher.mockImplementation(() => new Promise<Response>((resolve) => (release = resolve)))
	mocks.message?.({ data: { id: "id", binding: "current", tag: "revoked" } })
	vi.stubGlobal("Notification", { permission: "denied" })
	release!(new Response(JSON.stringify({ active: true })))
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(mocks.show).not.toHaveBeenCalled()
})

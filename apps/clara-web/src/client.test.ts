// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ openPlaybook: vi.fn(), openChat: vi.fn(), configure: vi.fn() }))
vi.mock("./live-client", () => ({
	live: { openPlaybook: mocks.openPlaybook, openChat: mocks.openChat },
	configureLiveClient: mocks.configure,
}))
import { clara, configureClaraClient, setExpectedRequestUser } from "./client"
afterEach(() => {
	configureClaraClient({ apiBaseUrl: "", routerBasePath: "" })
	setExpectedRequestUser(null)
	vi.unstubAllGlobals()
	vi.clearAllMocks()
})
it("keeps playbook execution on finite HTTP and preserves reasoning effort before subscribing to its run", async () => {
	const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ playbookRunId: "run" })))
	vi.stubGlobal("fetch", fetcher)
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.close()
		},
	})
	mocks.openPlaybook.mockResolvedValue(body)
	configureClaraClient({ apiBaseUrl: "https://clara.example", routerBasePath: "/app" })
	expect(await clara.playbooks.startRun("p", { reasoning_effort: "high", inputs: { scene: "story" } })).toBe(body)
	const [url, options] = fetcher.mock.calls[0]
	expect(url).toBe("https://clara.example/api/playbooks/p/run")
	expect(new Headers(options?.headers).get("Accept")).toBe("application/json")
	expect(new Headers(options?.headers).get("X-Clara-Run-Receipt")).toBe("1")
	expect(new Headers(options?.headers).get("X-Clara-Expected-User")).toBeNull()
	expect(JSON.parse(options?.body as string)).toEqual({ reasoning_effort: "high", inputs: { scene: "story" } })
	expect(mocks.openPlaybook).toHaveBeenCalledWith("p", "run", undefined)
	expect(fetcher).toHaveBeenCalledOnce()
})
it("uses metadata discovery for reconnect and keeps chat reconnect on the shared transport", async () => {
	const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ playbookRunId: null })))
	vi.stubGlobal("fetch", fetcher)
	expect(await clara.playbooks.reconnectRun("p")).toBeNull()
	expect(mocks.openPlaybook).not.toHaveBeenCalled()
	expect(clara.chat.reconnect).toBe(mocks.openChat)
})

it("binds native reads and run receipts to their loaded profile without changing the authenticated identity", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ playbookRunId: null }))))
	vi.stubGlobal("fetch", fetcher)
	setExpectedRequestUser("user-1")
	await clara.runs.list(80)
	await clara.playbooks.reconnectRun("p")
	for (const [, init] of fetcher.mock.calls)
		expect(new Headers(init?.headers).get("X-Clara-Expected-User")).toBe("user-1")
	setExpectedRequestUser(null)
	await clara.runs.list(80)
	expect(new Headers(fetcher.mock.lastCall?.[1]?.headers).get("X-Clara-Expected-User")).toBeNull()
})

it("retains the accepted receipt when live replay cannot be opened", async () => {
	const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ playbookRunId: "accepted" })))
	vi.stubGlobal("fetch", fetcher)
	mocks.openPlaybook.mockResolvedValue(null)
	await expect(clara.playbooks.startRun("p")).rejects.toMatchObject({ acceptedRunId: "accepted", status: 409 })
	expect(fetcher).toHaveBeenCalledOnce()
})

import { afterAll, beforeEach, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"

const native = vi.hoisted(() => ({
	root: "",
	owner: undefined as
		Awaited<ReturnType<typeof import("../../../server/test-core-owner").startCoreTestOwner>> | undefined,
}))

const transport = vi.hoisted(() =>
	Object.assign(vi.fn<(input: Record<string, unknown>) => unknown>(), {
		async: vi.fn<(input: Record<string, unknown>) => Promise<unknown>>(),
	}),
)
vi.mock("./go-engine.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./go-engine.ts")>()
	const { startCoreTestOwner } = await import("../../../server/test-core-owner")
	const { resolve } = await import("node:path")
	native.owner = await startCoreTestOwner()
	const query = actual.createGoQuery(
		() => JSON.stringify({ socketPath: native.owner!.nativeSocketPath, path: "/_clara/effects" }),
		() => resolve("scripts/core-owner-client.mjs"),
	)
	return {
		...actual,
		createGoQuery: (executable: () => string) => {
			if (executable().includes('"/_clara/effects"'))
				return Object.assign(
					<T>(request: Record<string, unknown>) => query<T>({ ...request, _testRoot: native.root }),
					{
						async: <T>(request: Record<string, unknown>, signal?: AbortSignal) =>
							query.async<T>({ ...request, _testRoot: native.root }, signal),
					},
				)
			return transport
		},
	}
})
vi.mock("./paths.ts", () => ({ CLARA_DIR: "/test/clara" }))
vi.mock("./app-root.ts", () => ({ appRoot: () => "/test/app" }))
vi.mock("./users.ts", () => ({ currentUserId: () => "user-1" }))

beforeEach(() => {
	native.root = join(tmpdir(), "clara-domain-client-native-" + randomUUID())
	vi.resetModules()
	transport.mockReset()
	transport.async.mockReset()
})

afterAll(async () => {
	await native.owner?.close()
})

const request = { domain: "scratchpad", op: "write", path: "notes", content: "same\n", mode: "append" }
const before = { key: "/test/clara/scratchpad/user-1/notes", root: "parent", offset: 12, source: { id: "inode" } }

it("retains opaque positive child observations across delayed root-only replies", async () => {
	const client = await import("./domain-client.ts")
	const root = { path: "/test/clara", id: "original-root" }
	const shared = { path: "/test/clara/shared", id: "original-shared" }
	client.domainObservations({ source: root })
	client.domainObservations({ source: { ...root, shared } })
	client.domainObservations({ source: { ...root, shared, phoneLink: true } })
	client.domainObservations({ source: root })
	client.domainObservations({ source: { ...root, shared: { ...shared, id: "replacement" } } })
	expect(client.domainObservations().source).toEqual({ ...root, shared, phoneLink: true })
})

it("retains the exact Go continuation while publication is in flight", async () => {
	let finish!: (reply: unknown) => void
	transport.async
		.mockImplementationOnce((input: Record<string, unknown>) =>
			Promise.resolve({ next: { ...input, before }, source: { path: "/test/clara", id: "root" } }),
		)
		.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
	const client = await import("./domain-client.ts")
	const pending = client.domainQueryAsync(request)
	await vi.waitFor(() => expect(transport.async).toHaveBeenCalledTimes(2))
	const [active] = client.domainObservations().active
	expect(active).toMatchObject({ ...request, before, user: "user-1" })
	expect(typeof active.callId).toBe("string")
	expect(transport.async.mock.calls[1][0].callId).toBe(transport.async.mock.calls[0][0].callId)
	finish({ result: { bytes: 5 } })
	expect(await pending).toMatchObject({ result: { bytes: 5 } })
	expect(client.domainObservations().active).toEqual([])
})

it("recovers a lost publication reply using its retained offset rather than preparing again", async () => {
	const { GoTransportError } = await import("./go-engine.ts")
	transport.async
		.mockImplementationOnce((input: Record<string, unknown>) => Promise.resolve({ next: { ...input, before } }))
		.mockRejectedValueOnce(new GoTransportError("worker replaced"))
		.mockResolvedValueOnce({ result: { bytes: 5 } })
	const client = await import("./domain-client.ts")
	const deferred = vi.fn()
	const pending = client.domainQueryAsync(request, deferred)
	await vi.waitFor(() => expect(deferred).toHaveBeenCalledTimes(1))
	expect(client.domainObservations().active).toEqual([expect.objectContaining({ before, recovering: true })])
	await pending
	expect(transport.async.mock.calls[2][0]).toMatchObject({ before, recovering: true })
	expect(transport.async.mock.calls[2][0].callId).toBe(transport.async.mock.calls[0][0].callId)
	expect(client.domainObservations().active).toEqual([])
})

it("keeps a synchronous lost publication recoverable after returning the interruption", async () => {
	const { GoTransportError } = await import("./go-engine.ts")
	let finish!: (reply: unknown) => void
	transport
		.mockImplementationOnce((input: Record<string, unknown>) => ({ next: { ...input, before } }))
		.mockImplementationOnce(() => {
			throw new GoTransportError("worker replaced")
		})
	transport.async.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
	const client = await import("./domain-client.ts")
	expect(() => client.domainQuery(request)).toThrow("worker replaced")
	expect(client.domainObservations().active).toEqual([expect.objectContaining({ before, recovering: true })])
	expect(transport.async.mock.calls[0][0]).toMatchObject({ before, recovering: true })
	finish({ result: { bytes: 5 } })
	await vi.waitFor(() => expect(client.domainObservations().active).toEqual([]))
})

it("retains public Go observations without issuing another domain request", async () => {
	const client = await import("./domain-client.ts")
	const source = { path: "/test/clara", id: "original" }
	const latest = { owner: "1:100", version: 3, states: [{ path: "known", known: true }] }
	expect(client.domainObservations({ source, observation: latest })).toMatchObject({ source, observation: latest })
	expect(client.domainObservations({ observation: { ...latest, version: 2, states: [] } }).observation).toEqual(
		latest,
	)
	expect(transport).not.toHaveBeenCalled()
	expect(transport.async).not.toHaveBeenCalled()
})

it("holds public prepared writes alongside live private calls without dispatching either twice", async () => {
	const client = await import("./domain-client.ts")
	let finish!: (value: unknown) => void
	transport.async.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
	const privateCall = client.domainQueryAsync({ ...request, callId: "private" })
	const pending = { domain: "identity", op: "publish", callId: "public", plans: [{ revision: 1 }], public: true }
	expect(client.domainObservations({ pending }).active).toEqual([
		expect.objectContaining({ callId: "private" }),
		pending,
	])
	expect(client.domainObservations({ settled: "public" }).active).toEqual([
		expect.objectContaining({ callId: "private" }),
	])
	expect(transport.async).toHaveBeenCalledTimes(1)
	finish({ result: true })
	await privateCall
	expect(client.domainObservations().active).toEqual([])
})

it("keeps a returned native error when a delayed registration observation arrives", async () => {
	const client = await import("./domain-client.ts")
	const pending = { domain: "tool-invoke", callId: "run:call", nativeModel: { operation: "model" } }
	const completed = { ...pending, completed: { error: "Original uncertain exchange", outcomeUnknown: true } }
	client.domainObservations({ pending })
	client.domainObservations({ pending: completed })
	client.domainObservations({ pending })
	expect(client.domainObservations({ lookupCall: "run:call" }).active).toEqual([completed])
	// Workflow terminal projection may still advance an already returned reply.
	const terminal = { ...completed, stage: "workflow-result", completed: { result: "Retained final output" } }
	client.domainObservations({ pending: terminal })
	expect(client.domainObservations({ lookupCall: "run:call" }).active).toEqual([terminal])
	client.domainObservations({ settled: "run:call" })
	expect(client.domainObservations().active).toEqual([])
})

it("keeps a raw native model reply over delayed registration without blocking the next operation", async () => {
	const client = await import("./domain-client.ts")
	const registration = { domain: "tool-invoke", callId: "run:model", nativeModel: { operation: "model:1" } }
	const returned = {
		...registration,
		nativeModel: { ...registration.nativeModel, reply: { status: "done", value: { content: "Accepted answer" } } },
	}
	client.domainObservations({ pending: returned })
	for (const pending of [registration, { domain: registration.domain, callId: registration.callId }]) {
		client.domainObservations({ pending })
		expect(client.domainObservations({ lookupCall: registration.callId }).active).toEqual([returned])
	}
	const next = { ...registration, nativeModel: { operation: "model:2" } }
	client.domainObservations({ pending: next })
	expect(client.domainObservations({ lookupCall: registration.callId }).active).toEqual([next])
	const completed = { ...next, completed: { result: "Final answer" } }
	client.domainObservations({ pending: completed })
	client.domainObservations({ pending: returned })
	expect(client.domainObservations({ lookupCall: registration.callId }).active).toEqual([completed])
	client.domainObservations({ settled: registration.callId })
})

it("retains the called settings value when the caller edits its draft during a lost preparation reply", async () => {
	const { GoTransportError } = await import("./go-engine.ts")
	transport.async
		.mockRejectedValueOnce(new GoTransportError("preparation reply lost"))
		.mockResolvedValueOnce({ result: { saved: true } })
	const client = await import("./domain-client.ts")
	const value = { defaultModel: "selected", nested: { keep: "original" } }
	const pending = client.domainQueryAsync({ domain: "settings", op: "save-device", value })
	value.defaultModel = "later draft"
	value.nested.keep = "changed"
	await pending
	expect(transport.async.mock.calls[1][0].value).toEqual({
		defaultModel: "selected",
		nested: { keep: "original" },
	})
	expect(client.domainObservations().active).toEqual([])
})

it("does not resurrect copied files from replies older than a canonical deletion", async () => {
	const client = await import("./domain-client.ts")
	const before = { owner: "definitions:100:original", version: 3, roots: { copied: { files: ["tools.json"] } } }
	const deleted = { ...before, version: 4, roots: { copied: { files: [] } } }
	client.domainObservations({ definitionSources: before })
	client.domainObservations({ definitionSources: deleted })
	client.domainObservations({ definitionSources: before })
	expect(client.domainObservations().definitionSources).toEqual(deleted)
	const restored = { ...deleted, owner: "definitions:200:replacement", version: 1 }
	client.domainObservations({ definitionSources: restored })
	client.domainObservations({ definitionSources: { ...before, version: 99 } })
	expect(client.domainObservations().definitionSources).toEqual(restored)
})

it("keeps native live-run observations ordered and scoped without becoming another run owner", async () => {
	const client = await import("./domain-client.ts")
	const earlier = {
		id: "same-run",
		userId: "user-1",
		version: 3,
		pendingMessageEvents: [{ type: "text", text: "saved" }],
	}
	const completed = { ...earlier, version: 4, status: "done", pendingMessageEvents: [] }
	const other = { ...earlier, userId: "other", version: 1 }
	client.domainObservations({ liveRun: earlier })
	client.domainObservations({ liveRun: completed })
	client.domainObservations({ liveRun: other })
	client.domainObservations({ liveRun: earlier })
	expect(client.domainObservations().liveRuns).toEqual([completed, other])
	expect(client.domainObservations({ lookupCall: "unrelated" })).not.toHaveProperty("liveRuns")
	expect(transport).not.toHaveBeenCalled()
	expect(transport.async).not.toHaveBeenCalled()
})

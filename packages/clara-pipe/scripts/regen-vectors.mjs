/**
 * Regenerates the frozen test vectors in ../vectors/.
 *
 * The vectors are the cross-language contract (TS box / Kotlin app). They are
 * FROZEN: regenerate only when the protocol spec legitimately changes, and
 * review the diff carefully. Run from the repo root:
 *
 *   node packages/clara-pipe/scripts/regen-vectors.mjs
 */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const { canonicalJson, sha256Hex } = await import(join(root, "src/canonical.ts"))
const { encodeFrame } = await import(join(root, "src/frames.ts"))
const { computeChangelog } = await import(join(root, "src/changelog.ts"))

const hex = (bytes) =>
	Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("")

function concat(...arrays) {
	const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0))
	let off = 0
	for (const a of arrays) {
		out.set(a, off)
		off += a.length
	}
	return out
}

/** Build a raw frame: 8-byte header (magic + BE length) + payload bytes. */
function rawFrame(magic, length, payload) {
	const header = new Uint8Array(8)
	const v = new DataView(header.buffer)
	v.setUint32(0, magic, false)
	v.setUint32(4, length, false)
	return concat(header, payload)
}

// ---------------------------------------------------------------------------
// canonical
// ---------------------------------------------------------------------------
const canonicalCases = [
	{
		name: "key-ordering",
		input: { zebra: 1, apple: "two", mango: { y: 3, b: [4, 5], a: null } },
	},
	{
		name: "unicode-and-escapes",
		input: { text: 'héllo "quoted" \\ back\nnew\tline \u0001 control — 中文 emoji ✨' },
	},
	{
		name: "integers",
		input: { big: 9007199254740991, neg: -7, zero: 0, tiny: 1 },
	},
	{
		name: "booleans-null",
		input: { a: true, b: false, c: null, d: [true, false, null] },
	},
	{
		name: "empty-structures",
		input: { obj: {}, arr: [], str: "" },
	},
	{
		name: "realistic-message-row",
		input: {
			id: 12345,
			session_id: "s_abc123",
			role: "assistant",
			content: '{"version":1,"parts":[{"type":"text","text":"Buy milk 🥛"}]}',
			created_at: 1755811200000,
		},
	},
]
const canonicalVectors = []
for (const c of canonicalCases) {
	const canonical = canonicalJson(c.input)
	canonicalVectors.push({ name: c.name, input: c.input, expect: { canonical, sha256: await sha256Hex(canonical) } })
}

// ---------------------------------------------------------------------------
// frames
// ---------------------------------------------------------------------------
const MAGIC = 0x434c5031
const frameCases = [
	{ name: "single-ping", frames: [{ t: "ping", seq: 1 }] },
	{
		name: "two-frames",
		frames: [
			{ t: "ping", seq: 1 },
			{ t: "pong", seq: 4, req: 1 },
		],
	},
	{
		name: "auth-with-payload",
		frames: [
			{
				t: "auth",
				seq: 7,
				phonePubkey: "aGVsbG8gd29ybGQ=",
				signature: "c2lnbmF0dXJl",
				user: "user-1",
				pin: "2747",
			},
		],
	},
]
const frameVectors = []
for (const c of frameCases) {
	const whole = concat(...c.frames.map((f) => encodeFrame(f)))
	// Split-delivery variant: irregular chunk sizes to exercise reassembly.
	const chunks = []
	let i = 0
	let n = 3
	while (i < whole.length) {
		chunks.push(hex(whole.subarray(i, i + n)))
		i += n
		n = 8 + (n % 13)
	}
	frameVectors.push({ name: c.name, hex: hex(whole), chunks, expect: { frames: c.frames } })
}
frameVectors.push(
	{
		name: "bad-magic",
		hex: hex(rawFrame(0xff4c5031, 2, new TextEncoder().encode("{}"))),
		expect: { error: "bad-magic" },
	},
	{
		name: "oversized-length",
		hex: hex(rawFrame(MAGIC, 16 * 1024 * 1024 + 1, new Uint8Array(0))),
		expect: { error: "oversized-length" },
	},
	{
		name: "invalid-utf8-payload",
		hex: hex(rawFrame(MAGIC, 1, new Uint8Array([0xff]))),
		expect: { error: "invalid-utf8" },
	},
	{
		name: "non-object-json",
		hex: hex(rawFrame(MAGIC, 7, new TextEncoder().encode("[1,2,3]"))),
		expect: { error: "non-object-json" },
	},
	{
		name: "missing-seq",
		hex: hex(rawFrame(MAGIC, 12, new TextEncoder().encode('{"t":"ping"}'))),
		expect: { error: "missing-seq" },
	},
)

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------
const M = (id, text) => ({
	id,
	session_id: "s1",
	role: id % 2 ? "user" : "assistant",
	content: JSON.stringify({ version: 1, parts: [{ type: "text", text }] }),
	created_at: 1755811200000 + id,
})

const syncCases = [
	{
		name: "sync-001-clean-baseline",
		store: {
			log: { messages: [M(1, "hello"), M(2, "hi there")], runs: [] },
			state: { todos: [{ id: "t1", text: "buy milk", done: false }] },
			tombstones: { messages: [], runs: [] },
		},
		steps: [{ cursors: {}, batchCap: 500 }],
	},
	{
		name: "sync-002-incremental-with-delete",
		store: {
			log: { messages: [M(1, "a"), M(2, "b"), M(3, "c"), M(4, "d"), M(5, "e")], runs: [] },
			state: {},
			tombstones: { messages: [{ id: 2 }], runs: [] },
		},
		steps: [
			{ cursors: { messages: { id: 3, del: 0 } }, batchCap: 500 },
			{ cursors: { messages: { id: 5, del: 1 } }, batchCap: 500 },
		],
	},
	{
		name: "sync-003-truncated-batch",
		store: {
			log: {
				messages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((id) => M(id, `m${id}`)),
				runs: [
					{ rowid: 1, id: "run-1", status: "done" },
					{ rowid: 2, id: "run-2", status: "done" },
					{ rowid: 3, id: "run-3", status: "done" },
				],
			},
			state: {},
			tombstones: { messages: [], runs: [] },
		},
		steps: [
			{ cursors: { messages: { id: 0, del: 0 }, runs: { id: 0, del: 0 } }, batchCap: 5 },
			{ cursors: { messages: { id: 5, del: 0 }, runs: { id: 0, del: 0 } }, batchCap: 5 },
			{ cursors: { messages: { id: 10, del: 0 }, runs: { id: 0, del: 0 } }, batchCap: 5 },
		],
	},
	{
		name: "sync-004-reconnect-resume",
		store: {
			log: { messages: [M(1, "a"), M(2, "b"), M(3, "c"), M(4, "d"), M(5, "e"), M(6, "f")], runs: [] },
			state: {},
			tombstones: { messages: [{ id: 2 }], runs: [] },
		},
		steps: [
			{ cursors: { messages: { id: 0, del: 0 } }, batchCap: 4 },
			{ cursors: { messages: { id: 4, del: 1 } }, batchCap: 4 },
		],
	},
	{
		name: "sync-005-idempotent-replay",
		store: {
			log: { messages: [M(1, "a"), M(2, "b")], runs: [] },
			state: { todos: [{ id: "t1", text: "keep" }] },
			tombstones: { messages: [], runs: [] },
		},
		steps: [
			{ cursors: {}, batchCap: 500 },
			{ cursors: { messages: { id: 2, del: 0 }, runs: { id: 0, del: 0 } }, batchCap: 500 },
		],
	},
	{
		name: "sync-006-state-snapshot",
		store: {
			log: { messages: [], runs: [] },
			state: {
				sessions: [
					{ id: "s1", name: "General", created_at: 1755811200000 },
					{ id: "s2", name: "Errands", created_at: 1755811200001 },
				],
			},
			tombstones: { messages: [], runs: [] },
		},
		steps: [
			{ cursors: {}, batchCap: 500 },
			// Unchanged: version committed by step 1 (the generator substitutes it).
			{ cursors: { sessions: "__STEP1_SESSIONS_VERSION__" }, batchCap: 500 },
		],
	},
]

const syncOut = []
for (const v of syncCases) {
	const store = {
		log: {
			messages: new Map((v.store.log.messages ?? []).map((r) => [r.id, r])),
			runs: new Map((v.store.log.runs ?? []).map((r) => [r.rowid, r])),
		},
		state: v.store.state ?? {},
		tombstones: {
			messages: (v.store.tombstones.messages ?? []).map((t, i) => ({ seq: i + 1, id: t.id })),
			runs: (v.store.tombstones.runs ?? []).map((t, i) => ({ seq: i + 1, id: t.id })),
		},
	}
	const steps = []
	for (const step of v.steps) {
		const cursors = { ...step.cursors }
		if (cursors.sessions === "__STEP1_SESSIONS_VERSION__") {
			cursors.sessions = steps[0].expect.sessions.version
		}
		const res = await computeChangelog(store, cursors, step.batchCap)
		const canonical = canonicalJson(res.entities)
		const expect = {
			truncated: res.truncated,
			canonical,
			batchSha256: await sha256Hex(canonical),
		}
		for (const [entity, delta] of Object.entries(res.entities)) {
			if (delta.kind === "log") {
				expect[entity] = {
					addedIds: delta.added.map((r) => r.id ?? r.rowid),
					added: delta.added,
					deleted: delta.deleted,
					cursor: delta.cursor,
				}
			} else {
				expect[entity] = { version: delta.version, snapshot: delta.snapshot }
			}
		}
		steps.push({ cursors, batchCap: step.batchCap, expect })
	}
	syncOut.push({ name: v.name, store: v.store, steps })
}

// ---------------------------------------------------------------------------
// write out
// ---------------------------------------------------------------------------
const dir = join(root, "vectors")
await mkdir(dir, { recursive: true })
const write = (name, data) => writeFile(join(dir, name), `${JSON.stringify(data, null, "\t")}\n`, "utf8")
await write("canonical.json", canonicalVectors)
await write("frames.json", frameVectors)
await write("sync.json", syncOut)
await write("manifest.json", {
	schema: 1,
	description:
		" Frozen cross-language test vectors for the Clara pipe protocol. The TS runner (src/vectors.test.ts) and the Kotlin port must both pass these files.",
	files: ["canonical.json", "frames.json", "sync.json", "canonical-loose.json"],
})
console.log("vectors written to", dir)

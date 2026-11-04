#!/usr/bin/env node
// Exercise the production worker and MAGI on disposable copies; never publish to live data.
import { createServer } from "vite"
import { existsSync } from "node:fs"
import { parseArgs } from "node:util"
import { mkdtemp, cp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"

const { values } = parseArgs({
	options: {
		settings: { type: "string" },
		collection: { type: "string" },
		anchor: { type: "string" },
		output: { type: "string" },
	},
})
if (!values.settings || !values.collection || !values.anchor || !values.output)
	throw new Error(
		"Usage: node scripts/try-memory-organization.mjs --settings FILE --collection DIRECTORY --anchor ID --output DIRECTORY",
	)
const temporary = await mkdtemp(join(tmpdir(), "clara-memory-trial-")),
	runtimeRoot = join(temporary, "runtime"),
	output = resolve(values.output)
await mkdir(output, { recursive: true, mode: 0o700 })
const save = (name, value) => writeFile(join(output, name), value, { mode: 0o600 })
const settings = JSON.parse(await readFile(values.settings, "utf8"))
await mkdir(join(runtimeRoot, "shared"), { recursive: true })
await writeFile(
	join(runtimeRoot, "shared/settings.json"),
	JSON.stringify({
		...settings,
		mcpServers: [],
		memoryContext: { ...settings.memoryContext, enabled: false },
	}),
	{ mode: 0o600 },
)
const vite = await createServer({
	server: { middlewareMode: true },
	appType: "custom",
	logLevel: "error",
	plugins: [
		{
			name: "trial-data-root",
			enforce: "pre",
			transform(code, id) {
				if (id.endsWith("/llm/native-request.ts"))
					return (
						code.replace(
							"export async function createChatCompletion(",
							"async function performChatCompletion(",
						) +
						"\nexport function createChatCompletion(client, body, options) {return globalThis.__claraMemoryTrial(body, () => performChatCompletion(client, body, options))}\n"
					)
				if (id.endsWith("/core/paths.ts") || id.endsWith("/core/overlay.ts"))
					return code.replaceAll('join(homedir(), ".clara")', JSON.stringify(runtimeRoot))
			},
		},
	],
})
const calls = []
let worker,
	stopping = false,
	round = 0,
	proposal
const stop = () => {
	stopping = true
	void worker?.stop()
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
const markdown = (title, memories) =>
	`# ${title}\n\n` +
	memories.map((m) => `## ${m.title ?? m.id}\n\n${m.id ? `ID: ${m.id}\n\n` : ""}${m.text}\n`).join("\n")
globalThis.__claraMemoryTrial = function (body, perform) {
	return (async () => {
		const tool = body.tools?.[0]?.function?.name
		if (tool === "suggest_memory") round++
		const system = body.messages[0].content
		const stage =
			tool === "suggest_memory"
				? "worker"
				: tool === "memory_publish"
					? "magi-publisher"
					: (system.match(/You are \*\*(Melchior|Balthasar|Caspar)\*\*/)?.[1]?.toLowerCase() ??
						"magi-verdict")
		const prefix = `${String(calls.length + 1).padStart(2, "0")}-round-${round}-${stage}`
		const entry = { round, stage, completed: false }
		calls.push(entry)
		await save(prefix + "-request.json", JSON.stringify(body, null, 2))
		console.log(`${new Date().toISOString()} round ${round}: ${stage} started`)
		try {
			const reply = await perform()
			entry.completed = true
			await save(prefix + "-response.json", JSON.stringify(reply, null, 2))
			const message = reply.choices[0]?.message
			if (message?.content) await save(prefix + ".md", message.content)
			if (tool === "suggest_memory") {
				proposal = JSON.parse(message.tool_calls[0].function.arguments)
				await save(`round-${round}-proposal.json`, JSON.stringify(proposal, null, 2))
				await save(`round-${round}-proposal.md`, markdown("Worker suggestion", proposal.memories))
				const input = JSON.parse(body.messages[1].content)
				await save("originals.md", markdown("Original candidate group", input.memories))
			}
			console.log(`${new Date().toISOString()} round ${round}: ${stage} completed`)
			return reply
		} catch (error) {
			entry.error = String(error)
			throw error
		}
	})()
}
try {
	const { CLARA_DIR } = await vite.ssrLoadModule("/src/lib/server/core/paths.ts")
	const { OVERLAY_DIR } = await vite.ssrLoadModule("/src/lib/server/core/overlay.ts")
	if (CLARA_DIR !== runtimeRoot || OVERLAY_DIR !== runtimeRoot) throw new Error("Trial data root was not isolated")
	const { markdownMemoryEngine } = await vite.ssrLoadModule("/src/lib/server/memory/markdown-config.ts")
	const { memoryText } = await vite.ssrLoadModule("/src/lib/server/memory/records.ts")
	const { publicationDigest } = await vite.ssrLoadModule("/src/lib/server/memory/record-digest.ts")
	const { readConsolidation, writeConsolidation } = await vite.ssrLoadModule(
		"/src/lib/server/memory/consolidation-ledger.ts",
	)
	const { runWithUserContext } = await vite.ssrLoadModule("/src/lib/server/core/users.ts")
	const { MemoryConsolidator } = await vite.ssrLoadModule("/src/lib/server/memory/consolidation-service.ts")
	const engine = markdownMemoryEngine(settings)
	if (!engine.root.startsWith(runtimeRoot + "/")) throw new Error("Engine is not isolated")
	await mkdir(engine.root, { recursive: true })
	await cp(join(resolve(values.collection), "records"), join(engine.root, "records"), { recursive: true })
	const vectors = join(resolve(values.collection), ".memory/vectors.gob")
	if (existsSync(vectors)) {
		await mkdir(join(engine.root, ".memory"))
		await cp(vectors, join(engine.root, ".memory/vectors.gob"))
	}
	const page = await engine.run("query", { limit: Number.MAX_SAFE_INTEGER })
	const originals = (await engine.run("get-many", { ids: page.items.map((m) => m.id) })).items
	if (!originals.some((d) => d.record.id === values.anchor)) throw new Error("Anchor not found")
	// Target this trial's anchor; retain every other record for the real neighbour search.
	writeConsolidation(engine.root, {
		version: 2,
		pending: {},
		organized: Object.fromEntries(
			originals
				.filter((d) => d.record.id !== values.anchor)
				.map((d) => [d.record.id, publicationDigest(d.record)]),
		),
	})
	// Run at 01:00 on the disposable clock so manual trials work at any time of day.
	const started = Date.now(),
		trialStart = new Date()
	trialStart.setHours(1, 0, 0, 0)
	worker = new MemoryConsolidator(undefined, () => trialStart.getTime() + Date.now() - started, 0)
	console.log(`Isolated trial prepared with ${originals.length} records; starting actual memory worker`)
	await runWithUserContext(settings.memoryStore?.userId ?? "user-1", () => worker.tick())
	const ledger = readConsolidation(engine.root)
	if (!ledger.receipt || ledger.transaction)
		throw new Error("Worker did not finish publication; inspect saved model requests and responses")
	const published = (await engine.run("get-many", { ids: ledger.receipt.ids })).items
	await save(
		"published.md",
		markdown(
			"Published by MAGI to the disposable collection",
			published.map((d) => ({ id: d.record.id, title: d.record.title, text: memoryText(d.record) })),
		),
	)
	const consumed = new Set(proposal.memories.flatMap((m) => m.replaces))
	for (const doc of originals.filter((d) => !consumed.has(d.record.id))) {
		const current = await engine.run("get", { id: doc.record.id })
		if (memoryText(current.record) !== memoryText(doc.record)) throw new Error("Unrelated memory text changed")
	}
	await save(
		"report.json",
		JSON.stringify(
			{
				anchor: values.anchor,
				publicationSucceeded: true,
				liveMemoriesChanged: false,
				calls,
				receipt: ledger.receipt,
				outputs: published.map((d) => ({
					id: d.record.id,
					title: d.record.title,
					words: memoryText(d.record).match(/\S+/g)?.length ?? 0,
				})),
			},
			null,
			2,
		),
	)
	console.log(`Publication confirmed: ${published.length} records. Live memories unchanged. Reports: ${output}`)
} finally {
	if (worker) await worker.stop()
	await (await vite.ssrLoadModule("/src/lib/server/tools/jobs/service.ts")).stopToolJobs()
	await save("calls.json", JSON.stringify({ stopping, calls }, null, 2))
	delete globalThis.__claraMemoryTrial
	process.off("SIGINT", stop)
	process.off("SIGTERM", stop)
	await vite.close()
	await rm(temporary, { recursive: true, force: true })
}

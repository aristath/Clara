/* global playbook, toolResult, finish */
if (!playbook.runId) throw new Error("Memory capture requires a durable playbook run")
// Completed content comes from Clara in the discussion. Saving performs no inference.
if (!Object.hasOwn(process.env, "metadata")) throw new Error("Supply metadata with a title and standalone memory")
const metadata = JSON.parse(process.env.metadata)
const input = {}
if (Object.hasOwn(process.env, "account")) input.account = process.env.account
if (Object.hasOwn(process.env, "sources")) input.sources = JSON.parse(process.env.sources)
if (Object.hasOwn(process.env, "context_sources")) input.context_sources = JSON.parse(process.env.context_sources)
const prepared = await toolResult("legacy_memory_prepare", input)
if (!prepared.ok || !Array.isArray(prepared.data?.accounts))
	throw new Error(prepared.text || "Memory preparation failed")
const saved = await toolResult("legacy_memory_store", {
	capture_id: playbook.runId,
	accounts: prepared.data.accounts,
	context: prepared.data.context,
	metadata,
})
if (!saved.ok) throw new Error(saved.text || "Memory persistence failed")
await finish(saved)

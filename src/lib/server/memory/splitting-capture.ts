import type { Settings } from "@clara/shared"
import { markdownMemoryEngine } from "./markdown-config"
import { commitConsolidation, readConsolidation, type PendingCapture } from "./consolidation-ledger"
import { memoryId } from "./identity"
import { publicationDigest } from "./record-digest"
import { memoryText } from "./records"
import { replaceMemoryText } from "./user-history"
import type { MemorySplitter } from "./splitting"

/** Only provisional captures enter this stage. Children never re-enter splitting. */
export async function splitMemoryCapture(
	settings: Settings,
	capture: string,
	split: MemorySplitter,
	signal?: AbortSignal,
) {
	const engine = markdownMemoryEngine(settings)
	const job = readConsolidation(engine.root).pending[capture]
	if (!job || job.stage === "unconsolidated") return
	const original = await engine.run("get", { id: capture }, { signal })
	const parts = await split(memoryText(original.record), signal)
	signal?.throwIfAborted()
	const pending = Object.create(null) as Record<string, PendingCapture>
	const writes = parts.map((part, i) => {
		// Replacing the original in place preserves its ID and existing references.
		const id = i === 0 ? capture : memoryId(`split:${capture}:${original.hash}:${i}`)
		const record = {
			...structuredClone(original.record),
			id,
			body: replaceMemoryText(original.record.body ?? "", undefined, part.text),
			taxonomies: part.taxonomies,
		}
		delete record.title
		if (i > 0) {
			delete record.links
			if (record.extra) {
				delete record.extra.metadata
				delete record.extra.operation_sha256
				delete record.extra.capture_sha256
			}
		}
		if (record.extra) {
			delete record.extra.publication_sha256
			if (record.extra.operation_sha256) record.extra.publication_sha256 = publicationDigest(record)
		}
		pending[id] = { owner: job.owner, stage: "unconsolidated", retryAt: 0 }
		return { record, ...(i === 0 ? { before: original.hash } : {}) }
	})
	await commitConsolidation(engine, { capture, writes, retire: [], pending })
}

import { writeFileSync } from "node:fs"
import { expect, it } from "vitest"
import { LinguaWorker } from "../integrations/llmlingua"
import { compactMessage, compactionSlm } from "./compaction"

/** Explicit opt-in qualification against real local models; all messages are synthetic. */
it.skipIf(process.env.CLARA_COMPACTION_LIVE !== "1")(
	"qualifies the real combined pipeline on representative messages",
	async () => {
		const worker = new LinguaWorker()
		const samples = [
			{ name: "short", text: "Yes, do that." },
			{
				name: "technical",
				text: "Keep the complete conversation in its Markdown file. Create a separate compact view for the model context. The latest ten messages stay full, and older messages use the compact view. Preserve original message IDs and source references so Clara can retrieve the original words whenever needed. Do not overwrite the archive or change what the chat UI displays.",
			},
			{
				name: "negation",
				text: "We considered deploying today, but rejected that plan. Do not deploy until tomorrow after the backup has been verified. The backup must finish first. Please preserve this order: verify the backup, then deploy tomorrow.",
			},
			{
				name: "uncertainty",
				text: "I suspect the cache might be causing the failure, but we have not confirmed that yet. Please investigate the cache before deciding to replace it. This is a hypothesis, not an established diagnosis, and I have not authorized a replacement.",
			},
			{
				name: "correction",
				text: "Earlier I suggested deleting the old record. I was wrong about that. Keep the old record intact and write the new version separately. My previous instruction to delete it is withdrawn. We need both versions so that we can compare them later.",
			},
			{
				name: "tone",
				text: "You caught me rushing again, love. Thank you for being patient with me. I am teasing you about the dramatic explanation, but I really do appreciate the care you put into this. Please keep that warmth while you explain the next step.",
			},
		]
		const results: unknown[] = []
		try {
			for (const [index, sample] of samples.entries()) {
				const record = await compactMessage(
					{ id: index + 1, role: "user", content: sample.text },
					{ compress: (text, signal) => worker.compress(text, signal), slm: compactionSlm },
					AbortSignal.timeout(120_000),
				)
				expect(record.retryAt, `models must actually run for ${sample.name}`).toBeUndefined()
				results.push({
					...sample,
					output: record.segments.map((s) => s.text).join("\n"),
					methods: record.methods,
				})
			}
			const toolRecord = await compactMessage(
				{
					id: 20,
					role: "assistant",
					content: {
						parts: [
							{
								type: "text",
								text: "<think>Private synthetic reasoning.</think>I am checking the backup first, as requested, before taking any deployment action. The sequence matters because the backup protects the full conversation record and lets us recover it if deployment fails.",
							},
							{
								type: "tool_call",
								id: "synthetic-call",
								name: "inspect_backup",
								args: { private: "payload" },
							},
							{
								type: "tool_result",
								id: "synthetic-call",
								name: "inspect_backup",
								result: "Synthetic backup verified",
							},
							{
								type: "text",
								text: "The backup was verified. I will wait until tomorrow before deploying, because that is the time you requested. We have not deployed yet, and this check alone does not authorize an earlier deployment.",
							},
						],
					},
				},
				{ compress: (text, signal) => worker.compress(text, signal), slm: compactionSlm },
				AbortSignal.timeout(120_000),
			)
			expect(toolRecord.retryAt).toBeUndefined()
			results.push({ name: "tool-heavy", output: toolRecord.segments, methods: toolRecord.methods })
		} finally {
			worker.stop()
			writeFileSync(
				process.env.CLARA_COMPACTION_REPORT ?? "/tmp/clara-compaction-qualification.json",
				JSON.stringify(results, null, 2),
			)
		}
	},
	900_000,
)

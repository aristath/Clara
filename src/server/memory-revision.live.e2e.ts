import testConfig from "../../tests/config.ts"
import { it, expect, vi } from "vitest"
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Settings } from "@clara/shared"
import { MarkdownMemoryEngine, type MarkdownRecord } from "$lib/server/memory/markdown-engine"
import * as config from "$lib/server/memory/markdown-config"
import { createMemoryRecord, memoryText } from "$lib/server/memory/records"
import { processMemoryCapture } from "$lib/server/memory/consolidation"
import * as completion from "$lib/server/memory/model"
import { buildModelRequest } from "$lib/server/chat/model-request"
import { memoryReviser } from "$lib/server/memory/revision-model"
import { readConsolidation } from "$lib/server/memory/consolidation-ledger"

/** Opt-in: configured inference, synthetic accounts and an isolated local catalogue only. */
it.skipIf(!testConfig.memoryRevisionLive)(
	"uses the actual writer and reviewer to revise person/topic accounts without losing their voices",
	async () => {
		const raw = JSON.parse(readFileSync(testConfig.memoryRevisionSettings!, "utf8")) as Settings
		const remote = (value: string) => {
			const url = new URL(value)
			if (["127.0.0.1", "localhost"].includes(url.hostname))
				url.hostname = testConfig.memoryRevisionHost ?? "clara.local"
			return url.toString().replace(/\/$/, "")
		}
		const settings: Settings = {
			...raw,
			memoryEngine: "legacy",
			llmBaseUrl: remote(raw.llmBaseUrl),
			memoryStore: {
				embeddingModel: raw.memoryStore!.embeddingModel,
				embeddingBaseUrl: testConfig.memoryRevisionEmbeddingUrl ?? remote(raw.memoryStore!.embeddingBaseUrl!),
				embeddingApiKey: raw.memoryStore!.embeddingApiKey,
				embeddingDims: raw.memoryStore!.embeddingDims,
			},
		}
		const root = mkdtempSync(join(tmpdir(), "clara-revision-live-"))
		const engine = new MarkdownMemoryEngine(
			root,
			{
				baseUrl: settings.memoryStore!.embeddingBaseUrl!,
				model: settings.memoryStore!.embeddingModel!,
				dimensions: settings.memoryStore!.embeddingDims,
				apiKey: settings.memoryStore!.embeddingApiKey,
			},
			"isolated-live",
		)
		const old = new MarkdownMemoryEngine(root)
		vi.spyOn(config, "markdownMemoryEngine").mockReturnValue(engine)
		const seed = async (subject: string, aliases: string[], text: string) =>
			createMemoryRecord(old, {
				body: text,
				taxonomies: {
					subject: [{ type: "text", text: subject }],
					aliases: aliases.map((text) => ({ type: "text", text })),
				},
			})
		const waitForIdle = async (signal?: AbortSignal) => {
			const deadline = AbortSignal.timeout(10 * 60 * 1000)
			for (;;) {
				signal?.throwIfAborted()
				deadline.throwIfAborted()
				const status = (await fetch(
					`http://${testConfig.memoryRevisionHost ?? "clara.local"}:8080/api/status`,
					{ signal: AbortSignal.any([deadline, ...(signal ? [signal] : [])]) },
				).then((r) => r.json())) as {
					models: { active_requests: number }[]
					gpu_admission: {
						phase: string
						media_job?: unknown
						queued_inference: number
						queued_media: number
					}
				}
				const gpu = status.gpu_admission
				if (
					status.models.every((m) => !m.active_requests) &&
					!gpu.media_job &&
					!gpu.queued_inference &&
					!gpu.queued_media &&
					gpu.phase === "llm"
				)
					return
				await new Promise((resolve) => setTimeout(resolve, 1000))
			}
		}
		const report: { name: string; requests: number; elapsedMs: number; memories: string[] }[] = []
		try {
			const semina = await seed(
				"Jane Example",
				["Jane"],
				"John borrowed books at Jane Example’s library workshop in 2030–2031. He borrowed 7 books and she recommended 3. The books were fucking useful.",
			)
			const euc = await seed(
				"Library Catalogue",
				["LIBCAT"],
				"John first used the library catalogue in 2032. He felt curious and uncertain: ‘It was fucking exhilarating.’",
			)
			const dimitra = await seed(
				"Sarah Example",
				["Sarah"],
				"Sarah Example played cello at a library concert. John expected the concert to go ahead; its cancellation left him deeply disappointed.",
			)
			const incoming = await createMemoryRecord(engine, {
				body: "Jane bound library books and worked as an IT library archivist. Sarah also played piano. John thinks the LIBCAT migration was in 2033, but he is not sure.",
			})
			const started = Date.now()
			let requests = 0
			await processMemoryCapture(settings, incoming.id, undefined, async (input, proposed, signal, window) => {
				process.stdout.write(`Waiting for idle before ${proposed ? "review" : "write"}\n`)
				await waitForIdle(signal)
				requests++
				process.stdout.write(`Live revision request ${requests}: ${proposed ? "review" : "write"}\n`)
				return memoryReviser(settings, window)(input, proposed, signal)
			})

			for (const [id, subject] of [
				[semina.id, "Jane Example"],
				[euc.id, "Library Catalogue"],
				[dimitra.id, "Sarah Example"],
			])
				expect((await engine.run("get", { id })).record.taxonomies?.subject).toEqual([
					{ type: "text", text: subject },
				])
			const memories = []
			for (const id of [semina.id, euc.id, dimitra.id])
				memories.push(memoryText((await engine.run("get", { id })).record))
			expect(memories[0]).toMatch(/7/)
			expect(memories[0]).toMatch(/3/)
			expect(memories[0]).toMatch(/fucking useful/i)
			expect(memories[0]).toMatch(/archivist/i)
			expect(memories[0]).toMatch(/bind|bound|bookbinding/i)
			expect(memories[1]).toContain("2032")
			expect(memories[1]).toContain("2033")
			expect(memories[1]).toMatch(/fucking exhilarating/)
			expect(memories[1]).toMatch(/unsure|uncertain|not sure|thinks|believes/i)
			expect(memories[2]).toMatch(/cello/i)
			expect(memories[2]).toMatch(/piano/i)
			expect(memories[2]).toMatch(/deeply disappointed|disappointment/i)
			expect(readConsolidation(root).pending).toEqual({})
			report.push({
				name: "multi-subject aliases and chronology",
				requests,
				elapsedMs: Date.now() - started,
				memories,
			})
			process.stdout.write(JSON.stringify(report, null, 2) + "\n")
			// Deliberately mistaken draft: exercise the fresh review against new subjects and cross-person corrections.
			const correction = await createMemoryRecord(engine, {
				body: "Correction: it was Jane who also played piano, not Sarah. Sarah played cello. Lucy Example is a separate person who repairs bicycles.",
			})
			let reviews = 0
			await processMemoryCapture(settings, correction.id, undefined, async (input, proposed, signal, window) => {
				if (!proposed)
					return {
						discard: [],
						memories: input.existing.map((m) => ({
							title: m.title ?? m.subject ?? "Existing account",
							subject: m.subject ?? "Existing account",
							aliases: m.aliases ?? [],
							replaces: [m.id],
							text: m.text,
							taxonomies: {
								...m.taxonomies,
								memory_type: [{ type: "text" as const, text: "event" }],
								topics: [{ type: "text" as const, text: m.subject ?? "Existing account" }],
							},
						})),
						needs_context: [],
					}
				process.stdout.write("Review repair: waiting for idle\n")
				await waitForIdle(signal)
				process.stdout.write("Review repair: inference started\n")
				reviews++
				return memoryReviser(settings, window)(input, proposed, signal)
			})
			const correctedJane = memoryText((await engine.run("get", { id: semina.id })).record),
				correctedSarah = memoryText((await engine.run("get", { id: dimitra.id })).record)
			expect(correctedJane).toMatch(/piano/i)
			expect(correctedJane).toMatch(/archivist/i)
			expect(correctedSarah).toMatch(/cello/i)
			expect(correctedSarah).not.toMatch(/(?:also |she |Sarah )play(?:ed|s) piano/i)
			const final = await engine.run("query", { limit: 100 }),
				docs = await engine.run("get-many", { ids: final.items.map((m) => m.id) })
			expect(
				docs.items.some(
					(m) => memoryText(m.record).includes("Lucy Example") && /repair.*bicycl/i.test(memoryText(m.record)),
				),
			).toBe(true)
			expect(readConsolidation(root).pending).toEqual({})
			process.stdout.write(
				JSON.stringify(
					{
						name: "review repairs mistaken no-op, cross-person correction and omitted new subject",
						reviews,
						memories: docs.items.map((d) => ({
							subject: d.record.taxonomies?.subject,
							text: memoryText(d.record),
						})),
					},
					null,
					2,
				) + "\n",
			)
		} finally {
			vi.restoreAllMocks()
			rmSync(root, { recursive: true, force: true })
		}
	},
	1200000,
)

/** Optional private case data stays outside the repository; the pipeline receives one capture at a time. */
it.skipIf(!testConfig.memoryRevisionCase)(
	"accumulates a supplied sequence without manual retries or output repairs",
	async () => {
		const data = JSON.parse(readFileSync(testConfig.memoryRevisionCase!, "utf8")) as {
			base: MarkdownRecord
			incoming: MarkdownRecord[]
			expectedSubject: string
			expectedAccountCount?: number
			preservePatterns: string[]
		}
		const raw = JSON.parse(readFileSync(testConfig.memoryRevisionSettings!, "utf8")) as Settings
		const remote = (value: string) => {
			const u = new URL(value)
			if (["localhost", "127.0.0.1"].includes(u.hostname))
				u.hostname = testConfig.memoryRevisionHost ?? "clara.local"
			return u.toString().replace(/\/$/, "")
		}
		const e = raw.memoryStore!,
			settings: Settings = {
				...raw,
				memoryEngine: "legacy",
				llmBaseUrl: remote(raw.llmBaseUrl),
				memoryStore: {
					...e,
					embeddingBaseUrl: testConfig.memoryRevisionEmbeddingUrl ?? remote(e.embeddingBaseUrl!),
				},
			}
		const root = mkdtempSync(join(tmpdir(), "clara-sequential-case-")),
			engine = new MarkdownMemoryEngine(
				root,
				{
					baseUrl: settings.memoryStore!.embeddingBaseUrl!,
					model: e.embeddingModel!,
					dimensions: e.embeddingDims,
					apiKey: e.embeddingApiKey,
					batchSize: 1,
					timeoutSeconds: 30,
				},
				"isolated-case",
			),
			seed = new MarkdownMemoryEngine(root)
		vi.spyOn(config, "markdownMemoryEngine").mockReturnValue(engine)
		const reportPath = testConfig.memoryRevisionReport ?? join(tmpdir(), "clara-sequential-case-report.json")
		const calls: {
				capture: string
				stage: string
				input: unknown
				plan?: unknown
				elapsedMs?: number
				error?: string
				response?: string
				request?: unknown
			}[] = [],
			passes: { incoming: MarkdownRecord; before: unknown; after?: unknown }[] = []
		let status = "Starting",
			final: unknown
		const save = () =>
			writeFileSync(
				reportPath,
				JSON.stringify(
					{
						status,
						model: settings.defaultModel,
						reasoning: "xhigh",
						sampling: "configured model defaults",
						originals: data,
						passes,
						calls,
						final,
					},
					null,
					2,
				),
				{ mode: 0o600 },
			)
		const complete = completion.memoryCompletion
		vi.spyOn(completion, "memoryCompletion").mockImplementation(async (...args) => {
			const call = calls.at(-1)
			if (call) {
				const [current, prompt, content, , contextWindow, responseFormat] = args
				call.request = {
					...buildModelRequest({
						model: current.defaultModel,
						reasoningEffort: "xhigh",
						contextWindow,
						tools: [],
						messages: [
							{ role: "system", content: prompt },
							{ role: "user", content },
						],
					}),
					stream: false,
					stream_options: undefined,
					response_format: responseFormat,
				}
				save()
			}
			const text = await complete(...args)
			if (call) {
				call.response = text
				save()
			}
			return text
		})

		const idle = async (signal?: AbortSignal) => {
			const bounded = AbortSignal.timeout(600000)
			for (;;) {
				const s = (await fetch(`http://${testConfig.memoryRevisionHost ?? "clara.local"}:8080/api/status`, {
					signal: AbortSignal.any([bounded, ...(signal ? [signal] : [])]),
				}).then((r) => r.json())) as {
					models: { active_requests: number }[]
					gpu_admission: { phase: string; media_job: unknown; queued_inference: number; queued_media: number }
				}
				const g = s.gpu_admission
				if (
					s.models.every((m) => !m.active_requests) &&
					g.phase === "llm" &&
					!g.media_job &&
					!g.queued_inference &&
					!g.queued_media
				)
					return
				await new Promise((resolve) => setTimeout(resolve, 1000))
			}
		}
		const accounts = async () => {
			const page = await engine.run("query", { limit: 1000 })
			return (await engine.run("get-many", { ids: page.items.map((m) => m.id) })).items
		}
		try {
			const base = await createMemoryRecord(seed, data.base)
			for (const incoming of data.incoming) {
				const pass: { incoming: MarkdownRecord; before: unknown; after?: unknown } = {
					incoming,
					before: await accounts(),
				}
				passes.push(pass)
				const capture = await createMemoryRecord(engine, incoming)
				await processMemoryCapture(settings, capture.id, undefined, async (input, proposed, signal, window) => {
					const stage = proposed ? "review" : "revision"
					status = `Pass ${passes.length}/${data.incoming.length}: waiting for idle before ${stage}`
					save()
					await idle(signal)
					const call = { capture: capture.id, stage, input } as (typeof calls)[number]
					calls.push(call)
					status = `Pass ${passes.length}/${data.incoming.length}: ${stage}`
					save()
					process.stdout.write(status + "\n")
					const start = Date.now()
					try {
						const plan = await memoryReviser(settings, window)(input, proposed, signal)
						call.plan = plan
						return plan
					} catch (error) {
						call.error = error instanceof Error ? error.message : String(error)
						throw error
					} finally {
						call.elapsedMs = Date.now() - start
						save()
					}
				})
				expect(readConsolidation(root).pending[capture.id]).toBeUndefined()
				pass.after = await accounts()
				status = `Pass ${passes.length}/${data.incoming.length} complete`
				save()
				expect((await engine.run("get", { id: base.id })).record.taxonomies?.subject).toEqual([
					{ type: "text", text: data.expectedSubject },
				])
			}
			const documents = await accounts()
			final = documents.map((d) => d.record)
			const text = documents.map((d) => memoryText(d.record)).join("\n")
			if (data.expectedAccountCount !== undefined) expect(documents).toHaveLength(data.expectedAccountCount)
			for (const pattern of data.preservePatterns) expect(text).toMatch(new RegExp(pattern, "iu"))
			expect(calls).toHaveLength(data.incoming.length * 2)
			status = "Complete: all passes succeeded on their first model attempts"
			save()
			process.stdout.write(status + "\n")
		} catch (error) {
			status = `Failed: ${error instanceof Error ? error.message : String(error)}`
			if (error instanceof Error && error.cause)
				process.stdout.write("Failure cause: " + JSON.stringify(error.cause) + "\n")
			save()
			throw error
		} finally {
			vi.restoreAllMocks()
			rmSync(root, { recursive: true, force: true })
		}
	},
	7200000,
)

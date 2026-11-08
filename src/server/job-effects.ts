import { randomUUID } from "node:crypto"
import { errorMessage } from "@clara/shared"
import { encodeGoValues, decodeGoValues } from "$lib/server/core/go-values"
import { executionHostIdentity, registerExecutionHost } from "$lib/server/core/domain-client"
import { currentUserId } from "$lib/server/core/users"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { invocationFingerprint } from "$lib/server/tools/jobs/invocation"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import { JobStorageError } from "$lib/server/tools/jobs/records"
import { MediaPublishedError } from "$lib/server/chat/media-records"

interface ProviderInput {
	operation: "render-image" | "render-video" | "poll" | "cancel" | "tool-effect"
	job: ToolJob & { direct?: boolean }
	effect?: Record<string, unknown>
}
interface ProviderReply {
	status: "missing" | "running" | "done"
	progress?: { events: unknown[]; after: number; more: boolean }
	receipt?: string
	value?: unknown
	pending?: unknown
	controlValue?: unknown
	failure?: {
		message: string
		storage: boolean
		provider?: unknown
		outcomeUnknown: boolean
		status?: number | string
		body?: string
		published?: boolean
		code?: string
		errno?: number
		timeout?: boolean
		reason?: string
	}
}
interface ProviderCall {
	user: string
	id: string
	input: ProviderInput
	fingerprint: string
	abort: AbortController
	reply: ProviderReply
	events: unknown[]
	eventsBase: number
	resume?: () => void
	control?: (command: Record<string, unknown>) => unknown
	release?: () => Promise<void>
	releasing?: Promise<void>
}

/** Retained physical calls. Go owns job policy, scheduling and resource leases.
 * Disconnecting or replacing Core leaves these handles and raw outcomes alive.
 */
export class JobProviderCalls {
	private calls = new Map<string, ProviderCall>()
	constructor(
		private execute: (
			input: ProviderInput,
			signal: AbortSignal,
			retain: (release: () => Promise<void>) => void,
			publish: (event: unknown) => void | Promise<void>,
			control: (handler: NonNullable<ProviderCall["control"]>) => void,
		) => Promise<unknown>,
	) {}

	inventory(user: string) {
		return [...this.calls.values()]
			.filter((call) => call.user === user)
			.map((call) => structuredClone({ id: call.id, input: call.input, ...call.reply }))
	}

	async request(user: string, args: Record<string, unknown>): Promise<ProviderReply> {
		if (typeof args.id !== "string" || !args.id) throw new Error("Provider invocation identity is required")
		const key = JSON.stringify([user, args.id])
		let call = this.calls.get(key)
		if (args.command === "start") {
			const input = structuredClone(args.input) as ProviderInput
			if (input?.job?.owner?.userId !== user) throw new Error("Provider invocation owner does not match")
			const fingerprint = invocationFingerprint(encodeGoValues(input as unknown as Record<string, unknown>))
			if (call && call.fingerprint !== fingerprint)
				throw new Error("Provider invocation identity already belongs to another action")
			if (!call) {
				const entry: ProviderCall = {
					user,
					id: args.id,
					input,
					fingerprint,
					abort: new AbortController(),
					reply: { status: "running" },
					events: [],
					eventsBase: 0,
				}
				// Register before invoking a provider, including one that throws synchronously.
				this.calls.set(key, (call = entry))
				void Promise.resolve()
					.then(() => {
						entry.abort.signal.throwIfAborted()
						return this.execute(
							structuredClone(input),
							entry.abort.signal,
							(release) => {
								entry.release = release
							},
							(event) => {
								if (input.effect?.kind === "playbook-javascript")
									return (async () => {
										while (entry.events.length >= 128 && !entry.abort.signal.aborted)
											await new Promise<void>((resolve) => {
												const wake = () => {
													entry.abort.signal.removeEventListener("abort", wake)
													resolve()
												}
												entry.resume = wake
												entry.abort.signal.addEventListener("abort", wake, { once: true })
											})
										entry.events.push(structuredClone(event))
									})()
								entry.events.push(structuredClone(event))
							},
							(handler) => {
								entry.control = handler
							},
						)
					})
					.then(
						(value) => {
							entry.reply = { status: "done", receipt: randomUUID(), value }
						},
						(error: unknown) => {
							const details =
								error && typeof error === "object"
									? (error as {
											status?: unknown
											body?: unknown
											code?: unknown
											errno?: unknown
											timeout?: unknown
											reason?: unknown
											provider?: unknown
											outcomeUnknown?: unknown
											published?: unknown
										})
									: {}
							const cause = error instanceof MediaPublishedError ? error.cause : undefined
							const published =
								typeof details.published === "boolean"
									? details.published
									: cause &&
										  typeof cause === "object" &&
										  "published" in cause &&
										  typeof cause.published === "boolean"
										? cause.published
										: undefined
							entry.reply = {
								status: "done",
								receipt: randomUUID(),
								failure: {
									message: errorMessage(error),
									storage: error instanceof JobStorageError,
									...(details.provider && typeof details.provider === "object"
										? { provider: details.provider }
										: {}),
									...(typeof details.status === "number" || typeof details.status === "string"
										? { status: details.status }
										: {}),
									...(typeof details.body === "string" ? { body: details.body } : {}),
									...(published === undefined ? {} : { published }),
									...(typeof details.code === "string" ? { code: details.code } : {}),
									...(typeof details.errno === "number" ? { errno: details.errno } : {}),
									...(typeof details.timeout === "boolean" ? { timeout: details.timeout } : {}),
									...(typeof details.reason === "string" ? { reason: details.reason } : {}),
									outcomeUnknown: !!details.outcomeUnknown,
								},
							}
						},
					)
			}
			if (args.cancelled === true)
				call.abort.abort(
					args.shutdown === true ? new RuntimeShutdownError() : new Error("Tool invocation cancelled"),
				)
		} else if (args.command === "cancel") {
			// Abort is a request, not proof that an uninterruptible action was undone.
			call?.abort.abort(
				args.shutdown === true ? new RuntimeShutdownError() : new Error("Tool invocation cancelled"),
			)
		} else if (args.command === "ack") {
			if (call?.reply.status === "done" && args.receipt === call.reply.receipt) {
				if (call.release) {
					const entry = call
					await (entry.releasing ??= Promise.resolve()
						.then(entry.release)
						.catch((error: unknown) => {
							entry.releasing = undefined
							throw error
						}))
				}
				if (this.calls.get(key) === call) this.calls.delete(key)
				call = undefined
			}
		} else if (args.command !== "status" && args.command !== "control")
			throw new Error("Unknown provider invocation operation")
		const reply: ProviderReply = structuredClone(call?.reply ?? { status: "missing" })
		if (call?.control) {
			if (args.command === "control")
				reply.controlValue = await call.control(args.control as Record<string, unknown>)
			else reply.pending = await call.control({ type: "observe" })
		}
		if (call && typeof args.after === "number" && Number.isSafeInteger(args.after) && args.after >= 0) {
			if (
				call.input.effect?.kind === "playbook-javascript" &&
				args.consumed === args.after &&
				args.after > call.eventsBase
			) {
				const count = Math.min(args.after - call.eventsBase, call.events.length)
				call.events.splice(0, count)
				call.eventsBase += count
				call.resume?.()
				call.resume = undefined
			}
			const index = Math.max(0, args.after - call.eventsBase),
				events = call.events.slice(index, index + 128),
				after = args.after + events.length
			reply.progress = {
				events: structuredClone(events),
				after,
				more: after < call.eventsBase + call.events.length,
			}
		}
		return reply
	}
}

const providers = new JobProviderCalls(async ({ operation, job, effect }, signal, retain, publish, control) => {
	signal.throwIfAborted()
	switch (operation) {
		case "render-image":
			return (await import("$lib/server/playbooks/image-render")).renderImage(job, signal)
		case "render-video":
			return (await import("$lib/server/playbooks/video-render")).renderVideo(job, signal)
		case "poll":
			return (await import("$lib/server/tools/jobs/backend")).pollVideoJob(job, signal)
		case "cancel":
			return (await import("$lib/server/tools/jobs/backend")).cancelVideoJobs(job)
		case "tool-effect": {
			if (effect?.kind === "playbook-javascript") {
				const { playbookJavascript } = await import("./playbook-javascript-effect")
				return playbookJavascript(
					effect.request as Record<string, unknown>,
					effect.executable as string,
					signal,
					publish,
					control,
				)
			}
			if (effect?.kind === "playbook-model-request") {
				const { playbookModelRequest } = await import("./playbook-model-effect")
				return playbookModelRequest(
					effect.request as Parameters<typeof playbookModelRequest>[0],
					signal,
					(event) => {
						void publish(event)
					},
				)
			}
			if (effect?.kind === "playbook-record") {
				const { playbookRecordEffect } = await import("./playbook-record-effect")
				return playbookRecordEffect(effect.operations as Parameters<typeof playbookRecordEffect>[0])
			}
			if (effect?.kind === "presence-dates") {
				const { resolvePresenceDates } = await import("$lib/server/presence/engine")
				const input: Record<string, unknown> = { dates: effect.known }
				resolvePresenceDates({ result: undefined, dates: effect.dates as string[] }, input)
				return input.dates
			}
			if (effect?.kind === "json-error") {
				try {
					JSON.parse(effect.text as string)
					return null
				} catch (error) {
					if (error instanceof SyntaxError) return error.message
					throw error
				}
			}
			if (effect?.kind === "audio-request") {
				const { audioRequest } = await import("$lib/server/audio/engine")
				const { op, ...args } = effect.request as { op: string; [key: string]: unknown }
				return audioRequest(op, args, signal)
			}
			if (effect?.kind === "audio-capture") {
				const { captureAudio } = await import("$lib/server/audio/capture")
				return captureAudio(
					effect.seconds as number,
					undefined,
					signal,
					effect.options as Parameters<typeof captureAudio>[3],
				)
			}
			if (effect?.kind === "speech-playback") {
				const { playSpeech } = await import("$lib/server/integrations/speech-replay")
				return playSpeech(
					effect.speech as Parameters<typeof playSpeech>[0],
					signal,
					effect.controls as Parameters<typeof playSpeech>[2],
				)
			}
			if (effect?.kind === "playbook-read") {
				const { readPlaybookRun } = await import("$lib/server/playbooks/read-run")
				return readPlaybookRun(effect.runId as string, effect.waitSeconds as number, signal)
			}
			if (effect?.kind === "playbook-run") {
				const { manualPlaybookEffect } = await import("./tool-playbook-effect")
				return manualPlaybookEffect(effect as Parameters<typeof manualPlaybookEffect>[0], job, signal)
			}
			if (effect?.kind === "media-process") {
				const { stitchVideos, extractVideoFrame } = await import("$lib/server/chat/video-frames")
				const request = effect.request as Record<string, unknown>
				if (request.op === "stitch-videos")
					return stitchVideos(
						request.ids as string[],
						request.includeAudio as boolean,
						request.filename as string,
						signal,
					)
				if (request.op === "extract-frame")
					return extractVideoFrame(
						request.id as string,
						request.frame as Parameters<typeof extractVideoFrame>[1],
						signal,
					)
				throw new Error("Unknown media processing operation")
			}
			if (effect?.kind === "media-preset-update") {
				const { editBreathingPresets, getBreathingMediaFile, updateBreathingMedia } =
					await import("$lib/server/integrations/breathing-presets")
				return editBreathingPresets(async () => {
					const id = effect.id as string
					if (!(await getBreathingMediaFile(id))) return null
					await updateBreathingMedia(id, effect.patch as Parameters<typeof updateBreathingMedia>[1])
					return getBreathingMediaFile(id)
				})
			}
			if (effect?.kind === "shell") {
				const { runCommand } = await import("$lib/server/integrations/shell-exec")
				return runCommand(effect.command as string, {
					cwd: effect.cwd as string | undefined,
					timeoutMs: effect.timeoutMs as number | undefined,
					env: effect.env as Record<string, string>,
					signal,
				})
			}
			if (effect?.kind === "playbook-process") {
				const { runNativeProcess } = await import("$lib/server/integrations/process-runtime")
				return runNativeProcess(effect.request as Record<string, unknown>, signal)
			}
			if (effect?.kind === "playbook-guard") {
				const { acquirePlaybookRun } = await import("$lib/server/playbooks/run-guard")
				const release = acquirePlaybookRun(String(effect.playbookId), {
					source: "manual",
					runId: String(effect.runId),
					title: String(effect.title),
				})
				retain(() => Promise.resolve(release()))
				return null
			}
			if (effect?.kind === "url-summarizer") {
				const baseURL = new URL(effect.baseURL as string).toString().replace(/\/$/, "")
				const response = await fetch(`${baseURL}/v1/articles/read`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(effect.body),
				})
				const body: unknown = response.ok ? await response.json() : await response.text().catch(() => "")
				return { status: response.status, body }
			}
			if (effect?.kind === "mcp-connect") {
				const selected = effect.selectedMcp as
					{ serverName: string; handle?: { generation?: string } } | undefined
				const { acquireMcpPool, retainMcpGeneration } = await import("$lib/server/integrations/mcp-pool")
				let lease: import("$lib/server/integrations/mcp-pool").MCPPoolLease
				if (selected) {
					if (!selected.handle?.generation) throw new Error("Selected MCP connection is unavailable")
					lease = retainMcpGeneration(selected.handle.generation)
				} else {
					const { loadSettings } = await import("$lib/server/core/settings")
					const { expandSettings } = await import("$lib/server/core/workspace")
					const settings = expandSettings(await loadSettings())
					lease = await acquireMcpPool(settings.mcpServers ?? [], { waitForInitial: true, signal })
				}
				// This physical handle owns the existing lease until canonical job
				// settlement, including permission repair between connect and call.
				retain(() => lease.release())
				if (!selected) return { handles: lease.handles() }
				const handle =
					lease.handles().find((handle) => handle.name === selected.serverName) ??
					(await lease.ensureConnected(selected.serverName, { wait: true, signal }))
				signal.throwIfAborted()
				return handle
			}
			if (effect?.kind === "mcp-call" || effect?.kind === "mcp-search") {
				const { mcpQueryAsync } = await import("$lib/server/integrations/mcp-engine")
				if (effect.kind === "mcp-search")
					return mcpQueryAsync(
						"search",
						{ args: effect.args, cause: effect.cause, baseURL: effect.baseURL },
						signal,
					)
				const selected = effect.selectedMcp as {
					rawToolName: string
					handle: import("$lib/server/integrations/mcp").MCPClientHandle
				}
				return mcpQueryAsync(
					"call",
					{
						generation: selected.handle.generation,
						name: selected.rawToolName,
						args: effect.args,
						callKey: `${job.owner.runId}:${job.callId}`,
					},
					signal,
				)
			}
			if (effect?.kind === "display-request") {
				const { sendDisplayRequest } = await import("$lib/server/display/client")
				return sendDisplayRequest(effect as unknown as Parameters<typeof sendDisplayRequest>[0], signal)
			}
			if (effect?.kind === "speech-prepare") {
				const { prepareSpeech } = await import("$lib/server/integrations/tts")
				return prepareSpeech(effect.input as Parameters<typeof prepareSpeech>[0], signal)
			}
			if (effect?.kind === "display-speech") {
				const { playSpeechOnDisplay } = await import("$lib/server/display/client")
				const speech = effect.speech as Parameters<typeof playSpeechOnDisplay>[0]
				return effect.controls === undefined
					? playSpeechOnDisplay(speech, signal)
					: playSpeechOnDisplay(speech, signal, effect.controls as Parameters<typeof playSpeechOnDisplay>[2])
			}
			if (effect?.kind === "sound") {
				if (effect.method === "catalog")
					return (await import("$lib/server/integrations/sound-library")).availableSounds()
				const { playSoundSequence, stopSoundPlayback } = await import("$lib/server/integrations/sound-renderer")
				if (effect.method === "stop") return stopSoundPlayback()
				if (effect.method === "play") {
					const { waitForResponseSoundLoop } = await import("$lib/server/integrations/breathing")
					await waitForResponseSoundLoop(effect.messageId as number | undefined, signal)
					return playSoundSequence(effect.sequence as string, signal, {
						duration: effect.duration as string | undefined,
						messageId: effect.messageId as number | undefined,
					})
				}
				throw new Error(`Unknown sound operation ${String(effect.method)}`)
			}
			if (effect?.kind === "lighting") {
				const { lightingEffect } = await import("./lighting-effect")
				return lightingEffect(effect as { method: unknown; args?: unknown[] }, signal)
			}

			if (effect?.kind === "subconscious-completion") {
				const { createChatCompletion } = await import("$lib/server/llm/native-request")
				const release = (
					await import("$lib/server/integrations/subconcious-activity")
				).trackSubconciousInference()
				const started = performance.now()
				try {
					const completion = await createChatCompletion(
						effect.client as Parameters<typeof createChatCompletion>[0],
						effect.params as Parameters<typeof createChatCompletion>[1],
						{ signal, maxRetries: 0 },
					)
					return { completion, elapsed_ms: performance.now() - started }
				} finally {
					release()
				}
			}

			throw new Error(`Physical tool effect ${String(effect?.kind)} is unavailable`)
		}
		default:
			throw new Error("Unknown physical job provider")
	}
})

export async function jobProviderEffect(args: Record<string, unknown>): Promise<Record<string, unknown>> {
	registerExecutionHost()
	if (args.host && args.host !== executionHostIdentity) return { status: "replaced", host: executionHostIdentity }
	decodeGoValues(args)
	if (args.command === "list")
		return encodeGoValues({ host: executionHostIdentity, calls: providers.inventory(currentUserId()) })
	return encodeGoValues({ host: executionHostIdentity, ...(await providers.request(currentUserId(), args)) })
}

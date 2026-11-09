import { conversationEffect } from "./conversation-effects"
import { seedSoul } from "$lib/server/core/identity"
import { requireUserId, runWithUserContext } from "$lib/server/core/users"
import { mobileAccessState } from "$lib/server/mobile"
import { isRecord } from "$lib/server/records"
import { authenticationObservation, retainAuthenticationObservation } from "$lib/server/core/auth-engine"
import { domainEffects } from "./domain-effects"
import { decodeGoValues, encodeGoValues } from "$lib/server/core/go-values"

/** Only the authenticated private runtime entry can dispatch these existing effects. */
export async function ownerEffect(request: Request): Promise<Response> {
	if (request.method !== "POST") return Response.json({ error: "Unknown legacy effect" }, { status: 404 })
	try {
		const body: unknown = await request.json()
		if (!isRecord(body) || typeof body.userId !== "string")
			return Response.json({ error: "Invalid legacy effect request" }, { status: 400 })
		decodeGoValues(body)
		const userId = requireUserId(body.userId),
			args = isRecord(body.args) ? body.args : {}
		return await runWithUserContext(userId, async () => {
			switch (body.action) {
				case "playbookReferences": {
					// Data-only bridge to the sole runtime-store owner until M4.5.
					const { playbookFiles } = await import("$lib/server/playbooks/runtime-files/files")
					const { CLARA_DIR } = await import("$lib/server/core/paths")
					const { join } = await import("node:path")
					return Response.json({
						value: playbookFiles(join(CLARA_DIR, "playbook-runtime")).query("pendingReferences"),
					})
				}
				case "playbookPrune": {
					const { playbookFiles } = await import("$lib/server/playbooks/runtime-files/files")
					const { CLARA_DIR } = await import("$lib/server/core/paths")
					const { join } = await import("node:path")
					return Response.json({
						value: playbookFiles(join(CLARA_DIR, "playbook-runtime")).call("prune", [
							args.protectedIds,
							args.now,
						]),
					})
				}
				case "liveFacts": {
					const { liveFacts } = await import("./live-facts")
					return Response.json({ value: liveFacts(args) })
				}
				case "liveSource": {
					const { liveSourceEffect } = await import("./live-source")
					return liveSourceEffect(args, userId, request)
				}
				case "jobProvider": {
					const { jobProviderEffect } = await import("./job-effects")
					return Response.json({ value: await jobProviderEffect(args) })
				}
				case "contextProvider": {
					const { contextProvider } = await import("./context-providers")
					return Response.json({ value: await contextProvider(args, request.signal) })
				}
				case "diagnosticPlaybooks":
				case "diagnosticMcp":
				case "diagnosticAudio": {
					const { diagnosticEffect } = await import("./diagnostic-effects")
					try {
						return Response.json({ value: { result: await diagnosticEffect(body.action, args) } })
					} catch (error) {
						return Response.json({
							value: { error: error instanceof Error ? error.message : String(error) },
						})
					}
				}
				case "subconsciousActivity": {
					const { subconciousActive } = await import("$lib/server/integrations/subconcious-activity")
					return Response.json({ value: subconciousActive() })
				}
				case "streamSpeech":
				case "mediaBreathing":
				case "mediaProcessing": {
					const { mediaEffect } = await import("./media-effects")
					return mediaEffect(body.action, args, request)
				}
				case "conversationAutonomyTimers":
				case "conversationContext":
				case "conversationChanges":
				case "conversationVoice":
				case "conversationReadChanged":
					return Response.json({ value: await conversationEffect(body.action, args) })
				case "domainObservations": {
					const value = domainEffects.domainObservations(body.args)
					if (body.args == null) {
						const { observeNativePlaybookStreams } = await import("$lib/server/playbooks/live-run-streams")
						const { playbookCleanupReady } = await import("$lib/server/playbooks/cleanup")
						Object.assign(value, {
							playbookStreams: observeNativePlaybookStreams(),
							playbookCleanupReady: playbookCleanupReady(),
						})
					}
					if (isRecord(args.liveRun) && args.liveRun.retired === true) {
						const { releaseChatRun } = await import("$lib/server/chat/run-state")
						releaseChatRun(String(args.liveRun.userId), String(args.liveRun.id))
					}
					return Response.json(encodeGoValues({ value }))
				}
				case "automationContext":
					return Response.json({ value: await domainEffects.automationContext() })
				case "agendaChanged":
					return Response.json({ value: await domainEffects.agendaChanged(args) })
				case "calendarSyncStatus":
					return Response.json({ value: await domainEffects.calendarSyncStatus() })
				case "runCalendarSync":
					return Response.json({ value: await domainEffects.runCalendarSync() })
				case "settingsDeviceApplied":
					return Response.json({ value: await domainEffects.settingsDeviceApplied(args) })
				case "validateBreathingPreset":
					return Response.json({ value: await domainEffects.validateBreathingPreset(args) })
				case "settingsUserApplied":
					return Response.json({ value: await domainEffects.settingsUserApplied(args) })
				case "authObservations":
					if (isRecord(args.state)) retainAuthenticationObservation(args.state)
					return Response.json({ value: authenticationObservation() ?? null })
				case "seedSoul":
					if (args.deferredOK === true) {
						await new Promise<void>((resolve) => {
							void seedSoul(userId, resolve).then(resolve, (error: unknown) => {
								console.warn(
									"SOUL initialization deferred:",
									error instanceof Error ? error.message : String(error),
								)
								resolve()
							})
						})
					} else await seedSoul(userId)
					return Response.json({ value: null })
				case "mobileState":
					return Response.json({ value: mobileAccessState() })
				default:
					return Response.json({ error: "Unknown legacy effect" }, { status: 404 })
			}
		})
	} catch (error) {
		console.warn("Legacy owner effect failed:", error instanceof Error ? error.message : String(error))
		return Response.json({ error: "Legacy effect unavailable" }, { status: 500 })
	}
}

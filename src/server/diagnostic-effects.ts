import type { Settings } from "$lib/types/settings"

// Facts from execution owners that remain in Node until M3-M5. Go owns the
// diagnostic response and supplies the already expanded configuration.
export async function diagnosticEffect(action: string, args: Record<string, unknown>): Promise<unknown> {
	if (action === "diagnosticAudio")
		return (await import("$lib/server/audio/transcription")).audioTranscriptionStatus()
	if (action === "diagnosticPlaybooks")
		return (await import("$lib/server/playbooks/definitions")).listPlaybookEntries()
	const { acquireMcpPool } = await import("$lib/server/integrations/mcp-pool")
	const lease = await acquireMcpPool(args.configs as Settings["mcpServers"])
	try {
		return {
			connected: lease.handles().map((handle) => ({ name: handle.name, tools: handle.tools.length })),
			servers: lease.states(),
		}
	} finally {
		await lease.release()
	}
}

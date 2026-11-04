import type { SoulDefinition, SoulVoice, SoulView } from "@clara/shared"
import type { IdentityVersion } from "../core/identity"
import { GoTransportError } from "../core/go-engine.ts"
import { identityCall } from "../core/identity-engine.ts"

export interface PreparedSoulProposal {
	soulDefinition: SoulDefinition
	currentView: SoulView
	proposedView: SoulView
	changes: string
}

/** Voice comes from the authenticated caller, never from model arguments. */
export function prepareSoulProposal(
	original: IdentityVersion | null,
	args: Record<string, unknown>,
	voice: SoulVoice = "front",
	kind: "patch" | "draft" = "patch",
): PreparedSoulProposal {
	const request = { domain: "soul-proposal", original, args, voice, kind }
	try {
		return identityCall("prepare-proposal", request)
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return identityCall("prepare-proposal", request)
	}
}

import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { playbookFiles } from "../playbooks/runtime-files/files"
import { mediaQuery } from "./media-engine"
import { domainObservations } from "../core/domain-client"

/** Pending execution records stay with their current owner until M4. */
export function mediaReferences(): { assets: Set<string>; pending: string } {
	const pendingReferences = [
		...playbookFiles(join(CLARA_DIR, "playbook-runtime")).query<Record<string, unknown>[]>("pendingReferences"),
		...domainObservations().active.filter((pending) => pending.toolInvocation),
	]
	const result = mediaQuery<{ assets: string[]; pending: string }>({ op: "references", pendingReferences })
	return { assets: new Set(result.assets), pending: result.pending }
}

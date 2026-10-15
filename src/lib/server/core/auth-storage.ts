import { CLARA_DIR } from "./paths"
import { securityFiles } from "./security-records"

export function getSecurityFiles() {
	return securityFiles(CLARA_DIR)
}

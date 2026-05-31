import type { AppStatements } from './statements'

export interface IdentityVersion {
	version: number
	content: string
	updatedAt: number
}

export function buildIdentityStore(stmts: AppStatements) {
	function getIdentityContent(key: string): string {
		const row = stmts.getIdentityContent.get(key) as { content: string } | undefined
		return row?.content ?? ''
	}

	function listIdentityVersions(key: string): IdentityVersion[] {
		return stmts.listIdentityVersions.all(key) as IdentityVersion[]
	}

	function getIdentityVersionContent(key: string, version: number): string | null {
		const row = stmts.getIdentityVersionContent.get(key, version) as { content: string } | undefined
		return row?.content ?? null
	}

	function insertIdentityVersion(key: string, content: string, now = Date.now()): void {
		stmts.insertIdentityVersion.run({ key, content, updatedAt: now })
	}

	return {
		getIdentityContent,
		listIdentityVersions,
		getIdentityVersionContent,
		insertIdentityVersion,
	}
}

import { decodeJson, encodeJson } from './mappers.ts'
import type { AppStatements } from './statements'

export function buildSettingsStore(stmts: AppStatements) {
	function setAppSetting(key: string, value: unknown, now = Date.now()): void {
		stmts.setAppSetting.run(key, encodeJson(value), now)
	}

	function getAppSetting<T = unknown>(key: string): T | null {
		const row = stmts.getAppSetting.get(key) as { value_json: string } | undefined
		return row ? decodeJson<T>(row.value_json) : null
	}

	return {
		setAppSetting,
		getAppSetting,
	}
}

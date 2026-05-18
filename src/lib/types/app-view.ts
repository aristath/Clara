export const APP_VIEWS = [
	'chat',
	'tasks',
	'avatar',
	'browser',
	'vnc',
	'skills',
	'memory',
	'runs',
	'artifacts',
	'diagnostics',
] as const

export const ACTIVE_VIEW_KEY = 'clara.activeView'

export type AppView = typeof APP_VIEWS[number]

const APP_VIEW_SET = new Set<string>(APP_VIEWS)

export function normalizeAppView(value: string | null): AppView {
	return value !== null && APP_VIEW_SET.has(value) ? value as AppView : 'chat'
}

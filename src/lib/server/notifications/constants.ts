export const SYSTEM_NOTIFICATIONS_SESSION_ID = "system_notifications"

export function isSystemNotificationsSession(sessionId: string): boolean {
	return sessionId === SYSTEM_NOTIFICATIONS_SESSION_ID
}

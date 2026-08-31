package clara.app.ui.components

import clara.app.system.service.ConnectionSnapshot
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ClaraShellTest {
	@Test
	fun `route label communicates meaning without relying on colour`() {
		assertEquals("Syncing with Clara", routePresentation(ConnectionSnapshot(connected = true, route = "CLOUDFLARE")).label)
		assertEquals("Clara connected", routePresentation(ConnectionSnapshot(connected = true, route = "CLOUDFLARE", lastSyncAt = 1)).label)
		assertEquals("Connecting to Clara", routePresentation(ConnectionSnapshot(message = "pipe closed — reconnecting")).label)
		assertEquals("Offline", routePresentation(ConnectionSnapshot()).label)
	}

	@Test
	fun `presence uses Clara's exact mirrored status and a quiet fallback`() {
		assertEquals("🧰 Building the Android app", claraStatusText(listOf(buildJsonObject { put("text", "  🧰 Building the Android app  ") })))
		assertEquals("Clara", claraStatusText(emptyList()))
		assertEquals("Clara", claraStatusText(listOf(buildJsonObject { put("text", "   ") })))
	}
}

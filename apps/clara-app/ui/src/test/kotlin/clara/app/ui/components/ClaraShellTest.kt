package clara.app.ui.components

import clara.app.system.service.ConnectionSnapshot
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ClaraShellTest {
	@Test
	fun `route label communicates meaning without relying on colour`() {
		assertEquals("Private route", routePresentation(ConnectionSnapshot(connected = true, route = "TOR")).label)
		assertEquals("On this network", routePresentation(ConnectionSnapshot(connected = true, route = "LAN_V4")).label)
		assertEquals("Starting private route", routePresentation(ConnectionSnapshot(message = "Starting Tor…")).label)
		assertEquals("Offline", routePresentation(ConnectionSnapshot()).label)
	}
}

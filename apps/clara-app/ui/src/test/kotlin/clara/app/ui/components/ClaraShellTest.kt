package clara.app.ui.components

import clara.app.system.service.ConnectionSnapshot
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ClaraShellTest {
	@Test
	fun `route label communicates meaning without relying on colour`() {
		assertEquals("Tor connected", routePresentation(ConnectionSnapshot(connected = true, route = "TOR")).label)
		assertEquals("Starting private route", routePresentation(ConnectionSnapshot(message = "Starting Tor…")).label)
		assertEquals("Offline", routePresentation(ConnectionSnapshot()).label)
	}
}

package clara.app.system.notifications

import kotlin.test.Test
import kotlin.test.assertEquals

class ClaraNotificationAppearanceTest {
	@Test
	fun `every stored Catppuccin flavor selects its exact mauve accent`() {
		assertEquals(0xFF8839EF.toInt(), notificationAccent("LATTE"))
		assertEquals(0xFFCA9EE6.toInt(), notificationAccent("frappe"))
		assertEquals(0xFFC6A0F6.toInt(), notificationAccent("Macchiato"))
		assertEquals(0xFFCBA6F7.toInt(), notificationAccent("MOCHA"))
	}

	@Test
	fun `missing and malformed preferences fail to the complete default flavor`() {
		assertEquals(0xFFCBA6F7.toInt(), notificationAccent(null))
		assertEquals(0xFFCBA6F7.toInt(), notificationAccent("unknown"))
	}
}

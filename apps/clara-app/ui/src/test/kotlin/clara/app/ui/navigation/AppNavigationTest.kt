package clara.app.ui.navigation

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class AppNavigationTest {
	@Test
	fun `every destination is selected directly from the flat menu`() {
		val calendar = NavigationReducer.reduce(NavigationState(), NavigationAction.Select(AppDestination.CALENDAR))
		val files = NavigationReducer.reduce(calendar, NavigationAction.Select(AppDestination.FILES))

		assertEquals(AppDestination.FILES, files.destination)
	}
}

package clara.app.ui.navigation

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class AppNavigationTest {
	@Test
	fun `more details return to more without losing the last working tab`() {
		val calendar = NavigationReducer.reduce(NavigationState(), NavigationAction.Select(AppDestination.CALENDAR))
		val more = NavigationReducer.reduce(calendar, NavigationAction.Select(AppDestination.MORE))
		val files = NavigationReducer.reduce(more, NavigationAction.Select(AppDestination.FILES))
		val back = NavigationReducer.reduce(files, NavigationAction.Back)

		assertEquals(AppDestination.MORE, back.destination)
		assertEquals(AppDestination.CALENDAR, back.previousPrimary)
	}
}

package clara.app.ui.navigation

enum class AppDestination(
	val label: String,
	val primary: Boolean = false,
) {
	CHAT("Chat", true),
	CALENDAR("Calendar", true),
	TODOS("Todos", true),
	MORE("More", true),
	OVERVIEW("Overview"),
	PROFILE("Profile"),
	FILES("Files"),
	ARTIFACTS("Artifacts"),
	MEMORY("Memory"),
	SKILLS("Skills"),
	SETTINGS("Settings"),
	CONNECT("Connect"),
	DIAGNOSTICS("Diagnostics"),
}

data class NavigationState(
	val destination: AppDestination = AppDestination.CHAT,
	val previousPrimary: AppDestination = AppDestination.CHAT,
)

sealed interface NavigationAction {
	data class Select(val destination: AppDestination) : NavigationAction

	data object Back : NavigationAction
}

object NavigationReducer {
	fun reduce(
		state: NavigationState,
		action: NavigationAction,
	): NavigationState =
		when (action) {
			is NavigationAction.Select -> {
				val destination = action.destination
				if (destination.primary) {
					NavigationState(destination, if (destination == AppDestination.MORE) state.previousPrimary else destination)
				} else {
					state.copy(destination = destination)
				}
			}

			NavigationAction.Back -> {
				if (state.destination.primary) state else state.copy(destination = AppDestination.MORE)
			}
		}
}

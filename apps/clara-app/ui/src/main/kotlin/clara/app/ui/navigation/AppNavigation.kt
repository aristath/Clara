package clara.app.ui.navigation

import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable

enum class AppDestination(
	val label: String,
) {
	CHAT("Chat"),
	CALENDAR("Calendar"),
	TODOS("Todos"),
	AUTOMATIONS("Automations"),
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
)

private val NavigationStateSaver =
	Saver<NavigationState, String>(
		save = { it.destination.name },
		restore = { saved ->
			NavigationState(runCatching { AppDestination.valueOf(saved) }.getOrDefault(AppDestination.CHAT))
		},
	)

@Composable
fun rememberNavigationState(): MutableState<NavigationState> =
	rememberSaveable(stateSaver = NavigationStateSaver) { mutableStateOf(NavigationState()) }

sealed interface NavigationAction {
	data class Select(val destination: AppDestination) : NavigationAction
}

object NavigationReducer {
	fun reduce(
		state: NavigationState,
		action: NavigationAction,
	): NavigationState =
		when (action) {
			is NavigationAction.Select -> state.copy(destination = action.destination)
		}
}

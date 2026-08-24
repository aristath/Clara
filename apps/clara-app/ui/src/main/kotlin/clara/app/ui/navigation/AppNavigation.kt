package clara.app.ui.navigation

import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable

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

private val NavigationStateSaver =
	Saver<NavigationState, List<String>>(
		save = { listOf(it.destination.name, it.previousPrimary.name) },
		restore = { values ->
			val destination = values.getOrNull(0)?.let { runCatching { AppDestination.valueOf(it) }.getOrNull() } ?: AppDestination.CHAT
			val previous = values.getOrNull(1)?.let { runCatching { AppDestination.valueOf(it) }.getOrNull() } ?: AppDestination.CHAT
			NavigationState(destination, previous.takeIf(AppDestination::primary) ?: AppDestination.CHAT)
		},
	)

@Composable
fun rememberNavigationState(): MutableState<NavigationState> =
	rememberSaveable(stateSaver = NavigationStateSaver) { mutableStateOf(NavigationState()) }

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

package clara.app.ui

import android.content.Context
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.os.SystemClock
import android.util.Base64
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.lifecycle.Lifecycle
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

@RunWith(AndroidJUnit4::class)
class MainActivityLifecycleInstrumentedTest {
	@get:Rule
	val compose = createEmptyComposeRule()

	private val context
		get() = ApplicationProvider.getApplicationContext<Context>()

	@Before
	fun seedOfflinePhone() {
		DataSyncService.unpair(context)
		DataSyncService.savePairing(
			context = context,
			boxPubkeyB64 = Base64.encodeToString(ByteArray(32) { it.toByte() }, Base64.NO_WRAP),
			user = "offline-user",
			endpoint = BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890"),
		)
		MirrorDb(context).use { db ->
			val todo = buildJsonObject {
				put("id", TODO_ID)
				put("title", TODO_TITLE)
				put("description", "Available without the box")
				put("priority", "high")
				put("done", false)
			}
			db.upsertRows("todos", mapOf("todos:$TODO_ID" to todo.toString()))
		}
	}

	@After
	fun eraseOfflinePhone() {
		DataSyncService.unpair(context)
	}

	@Test
	fun cachedTodoAndDraftSurviveLiteralRotationAndActivityRecreation() {
		ActivityScenario.launch(MainActivity::class.java).use { scenario ->
			compose.onNodeWithContentDescription("Open navigation menu").performClick()
			compose.onNodeWithText("Todos").performClick()
			compose.onNodeWithText(TODO_TITLE).assertExists()
			compose.onAllNodesWithText("Available without the box").assertCountEquals(0)
			compose.runOnIdle { assertFalse(DataSyncService.connectionState.value.connected) }

			compose.onNodeWithContentDescription("Edit $TODO_TITLE").performClick()
			compose.onNode(hasText("Available without the box") and hasSetTextAction()).assertExists()
			compose.onNode(hasText(TODO_TITLE) and hasSetTextAction()).performTextReplacement(DRAFT_TITLE)

			scenario.onActivity { activity -> activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE }
			compose.waitUntil(timeoutMillis = 15_000) {
				context.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
			}
			compose.onNodeWithText("Edit todo").assertExists()
			compose.onNode(hasText(DRAFT_TITLE) and hasSetTextAction()).assertExists()
			compose.onNodeWithText(TODO_TITLE).assertExists()

			scenario.recreate()
			compose.waitUntil(timeoutMillis = 15_000) {
				compose.onAllNodes(hasText(DRAFT_TITLE) and hasSetTextAction()).fetchSemanticsNodes().isNotEmpty()
			}
			compose.onNodeWithText("Edit todo").assertExists()
			compose.onNodeWithText(TODO_TITLE).assertExists()
			scenario.onActivity { activity -> activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED }
		}
	}

	@Test
	fun appLaunchRemainsResponsiveWhileBackgroundSyncOwnsTheDatabase() {
		val databaseHeld = CountDownLatch(1)
		val releaseDatabase = CountDownLatch(1)
		val executor = Executors.newFixedThreadPool(2)
		val holder =
			executor.submit {
				MirrorDb(context).use { db ->
					db.writableDatabase.beginTransaction()
					try {
						databaseHeld.countDown()
						releaseDatabase.await(10, TimeUnit.SECONDS)
					} finally {
						db.writableDatabase.endTransaction()
					}
				}
			}
		check(databaseHeld.await(5, TimeUnit.SECONDS)) { "Could not establish the concurrent sync transaction" }
		val launch = executor.submit<ActivityScenario<MainActivity>> { ActivityScenario.launch(MainActivity::class.java) }
		var scenario: ActivityScenario<MainActivity>? = null
		try {
			scenario = launch.get(2, TimeUnit.SECONDS)
			compose.onNodeWithContentDescription("Open navigation menu").assertExists()
			// Keep the competing writer past MirrorDb's five-second busy timeout.
			// Startup must remain alive instead of throwing from a detached IO job.
			val survivedBusyTimeoutAt = SystemClock.elapsedRealtime() + 5_500
			compose.waitUntil(timeoutMillis = 7_000) { SystemClock.elapsedRealtime() >= survivedBusyTimeoutAt }
			compose.onNodeWithContentDescription("Open navigation menu").assertExists()
		} catch (_: TimeoutException) {
			fail("Launching Clara blocked on the background database transaction")
		} finally {
			releaseDatabase.countDown()
			runCatching { scenario?.close() }
			runCatching { launch.get(10, TimeUnit.SECONDS).close() }
			holder.get(10, TimeUnit.SECONDS)
			executor.shutdownNow()
		}
	}

	@Test
	fun latestChatDraftSurvivesImmediateActivityRecreation() {
		ActivityScenario.launch(MainActivity::class.java).use { scenario ->
			compose.onNodeWithContentDescription("Open navigation menu").performClick()
			compose.onNodeWithText("Chat").performClick()
			compose.onNode(hasSetTextAction()).performTextReplacement(CHAT_DRAFT)

			scenario.recreate()

			compose.waitUntil(timeoutMillis = 15_000) {
				compose.onAllNodes(hasText(CHAT_DRAFT) and hasSetTextAction()).fetchSemanticsNodes().isNotEmpty()
			}
		}
	}

	@Test
	fun liveSyncExistsOnlyWhileTheActivityIsVisible() {
		ActivityScenario.launch(MainActivity::class.java).use { scenario ->
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE != null }

			scenario.moveToState(Lifecycle.State.CREATED)
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE == null }
			assertFalse(DataSyncService.connectionState.value.connected)

			scenario.moveToState(Lifecycle.State.RESUMED)
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE != null }
		}
	}

	@Test
	fun replacingAVisibleActivityKeepsTheExistingLiveService() {
		ActivityScenario.launch(MainActivity::class.java).use { scenario ->
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE != null }
			val original = checkNotNull(DataSyncService.INSTANCE)

			scenario.recreate()
			compose.onNodeWithText("Todos").assertExists()
			val stableAt = SystemClock.elapsedRealtime() + 1_500
			compose.waitUntil(timeoutMillis = 3_000) {
				SystemClock.elapsedRealtime() >= stableAt && DataSyncService.INSTANCE != null
			}
			assertSame(original, DataSyncService.INSTANCE)
		}
	}

	@Test
	fun explicitBackgroundConnectionKeepsTheLiveServiceRunning() {
		DataSyncService.setKeepLiveInBackground(context, true)
		ActivityScenario.launch(MainActivity::class.java).use { scenario ->
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE != null }

			scenario.moveToState(Lifecycle.State.CREATED)
			val stableAt = SystemClock.elapsedRealtime() + 1_000
			compose.waitUntil(timeoutMillis = 2_000) {
				SystemClock.elapsedRealtime() >= stableAt && DataSyncService.INSTANCE != null
			}
		}
	}

	private companion object {
		const val TODO_ID = 90_001
		const val TODO_TITLE = "Offline rotation todo"
		const val DRAFT_TITLE = "Offline rotation draft"
		const val CHAT_DRAFT = "Latest offline chat draft"
	}
}

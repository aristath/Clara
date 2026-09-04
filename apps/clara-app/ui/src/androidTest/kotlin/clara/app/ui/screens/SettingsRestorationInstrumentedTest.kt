package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun basicAndRuntimeSecretEditsSurviveRestorationAndClearAfterSave() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"settings.get" to settingsSnapshot(),
					"tools.list" to buildJsonObject { put("tools", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { SettingsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("http://router/v1").performTextReplacement("http://router/v2")
		runOnIdle { assertTrue(source.loadSensitiveDraft("settings:basic").orEmpty().contains("http://router/v2")) }
		onNodeWithText("LLM API key").performTextInput("runtime-secret")
		runOnIdle {
			assertEquals("runtime-secret", source.loadSensitiveDraft("settings:runtime-secret"))
			assertFalse(source.loadSensitiveDraft("settings:basic").orEmpty().contains("runtime-secret"))
		}
		onNodeWithText("Context").performClick()
		onNodeWithTag("Trusted context limit override (0 = router)").performScrollTo().performSemanticsAction(SemanticsActions.SetText) {
			it(AnnotatedString("65536"))
		}
		runOnIdle {
			val stored = source.loadSensitiveDraft("settings:basic").orEmpty()
			assertTrue(stored.contains("http://router/v2"))
			assertTrue(stored.contains("65536"))
		}
		restoration.emulateSaveAndRestore()

		onNodeWithTag("Trusted context limit override (0 = router)").assertTextContains("65536")
		onNodeWithTag("settings-list").performScrollToIndex(0)
		onNodeWithText("Runtime").performClick()
		onNodeWithText("http://router/v2").performScrollTo().assertExists()
		onNodeWithText("Save runtime settings").performScrollTo().performClick()
		val patch = source.enqueued.single().second["patch"]!!.jsonObject
		assertEquals("runtime-secret", patch["llmApiKey"]?.toString()?.trim('"'))
		runOnIdle { assertNull(source.loadSensitiveDraft("settings:runtime-secret")) }
		runOnIdle { assertTrue(source.loadSensitiveDraft("settings:basic").orEmpty().contains("65536")) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun settingsRejectUnpersistedEditsAndRetainDraftWhenAtomicQueueFails() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"settings.get" to settingsSnapshot(),
					"tools.list" to buildJsonObject { put("tools", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		setContent { ClaraTheme { SettingsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		runOnIdle { source.sensitiveDraftSaveSuccess = false }
		onNodeWithText("http://router/v1").performTextReplacement("http://must-not-appear/v1")
		onNodeWithText("Couldn’t save these settings securely", substring = true).assertIsDisplayed()
		onNodeWithText("http://router/v1").assertExists()
		runOnIdle { assertNull(source.loadSensitiveDraft("settings:basic")) }

		runOnIdle { source.sensitiveDraftSaveSuccess = true }
		onNodeWithText("http://router/v1").performSemanticsAction(SemanticsActions.SetText) {
			it(AnnotatedString("http://router/v2"))
		}
		runOnIdle {
			assertTrue(source.loadSensitiveDraft("settings:basic").orEmpty().contains("http://router/v2"))
			source.enqueueSuccess = false
		}
		onNodeWithText("Save runtime settings").performScrollTo().performClick()
		onNodeWithText("Unable to queue change and update encrypted drafts").assertIsDisplayed()
		runOnIdle {
			assertTrue(source.loadSensitiveDraft("settings:basic").orEmpty().contains("http://router/v2"))
			assertTrue(source.enqueued.isEmpty())
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun automationEditsSurviveRestorationAndClearAfterSave() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"settings.get" to settingsSnapshot(),
					"tools.list" to buildJsonObject { put("tools", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { SettingsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Automation").performClick()
		onNodeWithTag("Reflection interval (ms)").performScrollTo().performTextReplacement("3600000")
		waitUntil(timeoutMillis = 5_000) { source.loadSensitiveDraft("settings:basic").orEmpty().contains("3600000") }
		onNodeWithTag("automation-pre-turn-phrases").performScrollTo().performTextReplacement("inspect\nverify")
		waitUntil(timeoutMillis = 5_000) {
			val stored = source.loadSensitiveDraft("settings:basic").orEmpty()
			stored.contains("3600000") && stored.contains("inspect\\nverify")
		}
		restoration.emulateSaveAndRestore()

		onNodeWithTag("Reflection interval (ms)").assertTextContains("3600000")
		assertEquals(
			AnnotatedString("inspect\nverify"),
			onNodeWithTag("automation-pre-turn-phrases").fetchSemanticsNode().config[SemanticsProperties.EditableText],
		)
		onNodeWithText("Save automation settings").performScrollTo().performClick()
		runOnIdle { assertNull(source.loadSensitiveDraft("settings:basic")) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun toolPermissionEditsSurviveRestorationAndClearAfterSave() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"settings.get" to settingsSnapshot(),
					"tools.list" to buildJsonObject { put("tools", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { SettingsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithTag("settings-sections").performScrollToIndex(5)
		onNodeWithText("Tools").performClick()
		onNodeWithTag("permission:chat:default:deny").performScrollTo().performClick()
		runOnIdle {
			assertTrue(source.loadSensitiveDraft("settings:basic").orEmpty().contains("\"chat\":\"deny\""))
		}
		restoration.emulateSaveAndRestore()

		onNodeWithTag("permission:chat:default:deny").assertIsSelected()
		onNodeWithText("Save tool permissions").performScrollTo().performClick()
		runOnIdle { assertNull(source.loadSensitiveDraft("settings:basic")) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun memoryBackendEditsAndSecretsSurviveRestorationAndClearAfterSave() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"settings.get" to settingsSnapshot(),
					"tools.list" to buildJsonObject { put("tools", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { SettingsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithTag("settings-sections").performScrollToIndex(4)
		onNodeWithText("Memory").performClick()
		onNodeWithTag("Memory collection").performScrollTo().performTextReplacement("phone_memories")
		runOnIdle {
			assertTrue(source.loadSensitiveDraft("settings:memory").orEmpty().contains("phone_memories"))
		}
		onNodeWithTag("Vector store config").performScrollTo().performTextReplacement("{\"host\":\"db\",\"password\":\"vector-secret\"}")
		runOnIdle {
			assertTrue(source.loadSensitiveDraft("settings:memory").orEmpty().contains("vector-secret"))
			assertFalse(source.loadSensitiveDraft("settings:basic").orEmpty().contains("vector-secret"))
		}
		onNodeWithTag("Embedding API key").performScrollTo().performTextInput("embedding-secret")
		runOnIdle {
			assertTrue(source.loadSensitiveDraft("settings:memory").orEmpty().contains("embedding-secret"))
			assertFalse(source.loadSensitiveDraft("settings:basic").orEmpty().contains("embedding-secret"))
		}
		restoration.emulateSaveAndRestore()

		onNodeWithText("Save memory backend").performScrollTo().performClick()
		val patch = source.enqueued.single().second["patch"]!!.jsonObject
		val mem0 = (patch["memoryStore"]!!.jsonObject["mem0"]!!.jsonObject)
		assertEquals("phone_memories", mem0["collectionName"]?.toString()?.trim('"'))
		assertEquals("embedding-secret", mem0["embeddingApiKey"]?.toString()?.trim('"'))
		assertEquals("vector-secret", mem0["vectorStoreConfig"]!!.jsonObject["password"]?.toString()?.trim('"'))
		runOnIdle { assertNull(source.loadSensitiveDraft("settings:memory")) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun mcpEditorAndReplacementCredentialSurviveRestorationAndClearAfterSave() = runComposeUiTest {
		val servers = buildJsonArray {
			add(buildJsonObject {
				put("name", "private"); put("transport", "http"); put("url", "https://mcp.example")
				put("headers", buildJsonObject { put("AuthorizationConfigured", true) })
			})
		}
		val source =
			FakeSystemSource(
				mapOf(
					"settings.get" to settingsSnapshot(servers),
					"tools.list" to buildJsonObject { put("tools", buildJsonArray {}) },
				),
				enqueueSuccess = false,
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { SettingsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithTag("settings-sections").performScrollToIndex(6)
		onNodeWithText("Servers").performClick()
		onNodeWithText("private").performClick()
		onNodeWithTag("mcp-value:Authorization").performScrollTo().performTextInput("Bearer restored")
		runOnIdle { assertEquals(true, source.loadSensitiveDraft("settings:mcp-server").orEmpty().contains("Bearer restored")) }
		assertFalse(source.loadSensitiveDraft("settings:basic").orEmpty().contains("Bearer restored"))
		restoration.emulateSaveAndRestore()

		onNodeWithText("Back").performClick()
		runOnIdle { assertEquals(true, source.loadSensitiveDraft("settings:mcp-server").orEmpty().contains("Bearer restored")) }
		onNodeWithText("private").performClick()
		onNodeWithTag("mcp-value:Authorization").assertTextContains("Bearer restored")
		onNodeWithText("Discard draft").performScrollTo().assertExists()
		onNodeWithText("Save server").performScrollTo().performClick()
		onNodeWithText("Could not queue server change").performScrollTo().assertIsDisplayed()
		runOnIdle {
			assertTrue(source.loadSensitiveDraft("settings:mcp-server").orEmpty().contains("Bearer restored"))
			source.enqueueSuccess = true
		}
		onNodeWithText("Save server").performScrollTo().performClick()
		val mcp = source.enqueued.single().second["mcp"]!!.jsonObject
		assertEquals("Bearer restored", mcp["server"]!!.jsonObject["headers"]!!.jsonObject["Authorization"]?.toString()?.trim('"'))
		runOnIdle { assertEquals(null, source.loadSensitiveDraft("settings:mcp-server")) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun mcpEditorOpensAtomicallyKeepsCurrentInputVisibleAndProtectsDurableDraft() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"settings.get" to settingsSnapshot(),
					"tools.list" to buildJsonObject { put("tools", buildJsonArray {}) },
				),
				sensitiveDraftSaveSuccess = false,
			)
		val repository = ClaraRepository(source)
		setContent { ClaraTheme { SettingsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithTag("settings-sections").performScrollToIndex(6)
		onNodeWithText("Servers").performClick()
		onNodeWithText("Add server").performClick()
		onNodeWithText("Couldn’t open this server safely", substring = true).assertIsDisplayed()
		onAllNodesWithText("Save server").assertCountEquals(0)

		runOnIdle { source.sensitiveDraftSaveSuccess = true }
		onNodeWithText("Add server").performClick()
		onNodeWithText("Save server").assertIsDisplayed()
		val durable = source.loadSensitiveDraft("settings:mcp-server")
		runOnIdle { source.sensitiveDraftSaveSuccess = false }
		onNodeWithText("Server name").performTextInput("current-unsaved-server")
		onNodeWithText("Couldn’t save this server draft securely", substring = true).performScrollTo().assertIsDisplayed()
		onNodeWithText("current-unsaved-server").assertIsDisplayed()
		runOnIdle { assertEquals(durable, source.loadSensitiveDraft("settings:mcp-server")) }

		onNodeWithText("Discard draft").performScrollTo().performClick()
		onNodeWithText("Couldn’t discard this server draft securely", substring = true).performScrollTo().assertIsDisplayed()
		onNodeWithText("Save server").performScrollTo().assertIsDisplayed()
		runOnIdle { assertEquals(durable, source.loadSensitiveDraft("settings:mcp-server")) }
	}
}

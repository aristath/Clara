package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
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
		onNodeWithText("LLM API key").performTextInput("runtime-secret")
		onNodeWithText("Context").performClick()
		onNodeWithTag("Context size (tokens)").performScrollTo().performSemanticsAction(SemanticsActions.SetText) {
			it(AnnotatedString("65536"))
		}
		waitUntil(timeoutMillis = 5_000) {
			val stored = source.loadDraft("settings:basic").orEmpty()
			stored.contains("http://router/v2") && stored.contains("65536")
		}
		assertFalse(source.loadDraft("settings:basic").orEmpty().contains("runtime-secret"))
		waitUntil(timeoutMillis = 5_000) { source.loadSensitiveDraft("settings:runtime-secret") == "runtime-secret" }
		restoration.emulateSaveAndRestore()

		onNodeWithTag("Context size (tokens)").assertTextContains("65536")
		onNodeWithTag("settings-list").performScrollToIndex(0)
		onNodeWithText("Runtime").performClick()
		onNodeWithText("http://router/v2").performScrollTo().assertExists()
		onNodeWithText("Save runtime settings").performScrollTo().performClick()
		val patch = source.enqueued.single().second["patch"]!!.jsonObject
		assertEquals("runtime-secret", patch["llmApiKey"]?.toString()?.trim('"'))
		waitUntil(timeoutMillis = 5_000) { source.loadSensitiveDraft("settings:runtime-secret") == null }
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
		onNodeWithTag("automation-pre-turn-phrases").performScrollTo().performTextReplacement("inspect\nverify")
		waitUntil(timeoutMillis = 5_000) {
			val stored = source.loadDraft("settings:basic").orEmpty()
			stored.contains("3600000") && stored.contains("inspect\\nverify")
		}
		restoration.emulateSaveAndRestore()

		onNodeWithTag("Reflection interval (ms)").assertTextContains("3600000")
		assertEquals(
			AnnotatedString("inspect\nverify"),
			onNodeWithTag("automation-pre-turn-phrases").fetchSemanticsNode().config[SemanticsProperties.EditableText],
		)
		onNodeWithText("Save automation settings").performScrollTo().performClick()
		waitUntil(timeoutMillis = 5_000) { source.loadDraft("settings:basic") == null }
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
		waitUntil(timeoutMillis = 5_000) {
			source.loadDraft("settings:basic").orEmpty().contains("\"chat\":\"deny\"")
		}
		restoration.emulateSaveAndRestore()

		onNodeWithTag("permission:chat:default:deny").assertIsSelected()
		onNodeWithText("Save tool permissions").performScrollTo().performClick()
		waitUntil(timeoutMillis = 5_000) { source.loadDraft("settings:basic") == null }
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
		onNodeWithTag("Vector store config").performScrollTo().performTextReplacement("{\"host\":\"db\",\"password\":\"vector-secret\"}")
		onNodeWithTag("Embedding API key").performScrollTo().performTextInput("embedding-secret")
		waitUntil(timeoutMillis = 5_000) {
			source.loadSensitiveDraft("settings:memory").orEmpty().contains("embedding-secret")
		}
		assertFalse(source.loadDraft("settings:basic").orEmpty().contains("embedding-secret"))
		restoration.emulateSaveAndRestore()

		onNodeWithText("Save memory backend").performScrollTo().performClick()
		val patch = source.enqueued.single().second["patch"]!!.jsonObject
		val mem0 = (patch["memoryStore"]!!.jsonObject["mem0"]!!.jsonObject)
		assertEquals("phone_memories", mem0["collectionName"]?.toString()?.trim('"'))
		assertEquals("embedding-secret", mem0["embeddingApiKey"]?.toString()?.trim('"'))
		assertEquals("vector-secret", mem0["vectorStoreConfig"]!!.jsonObject["password"]?.toString()?.trim('"'))
		waitUntil(timeoutMillis = 5_000) { source.loadSensitiveDraft("settings:memory") == null }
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
		assertFalse(source.loadDraft("settings:basic").orEmpty().contains("Bearer restored"))
		restoration.emulateSaveAndRestore()

		onNodeWithText("Back").performClick()
		runOnIdle { assertEquals(true, source.loadSensitiveDraft("settings:mcp-server").orEmpty().contains("Bearer restored")) }
		onNodeWithText("private").performClick()
		onNodeWithTag("mcp-value:Authorization").assertTextContains("Bearer restored")
		onNodeWithText("Discard draft").performScrollTo().assertExists()
		onNodeWithText("Save server").performScrollTo().performClick()
		val mcp = source.enqueued.single().second["mcp"]!!.jsonObject
		assertEquals("Bearer restored", mcp["server"]!!.jsonObject["headers"]!!.jsonObject["Authorization"]?.toString()?.trim('"'))
		runOnIdle { assertEquals(null, source.loadSensitiveDraft("settings:mcp-server")) }
	}
}

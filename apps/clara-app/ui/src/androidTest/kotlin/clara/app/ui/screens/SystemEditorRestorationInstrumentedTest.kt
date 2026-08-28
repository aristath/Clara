package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SystemEditorRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun rejectedMemorySaveStaysVisibleAndRetryableWithItsDraft() = runComposeUiTest {
		val memory =
			buildJsonObject {
				put("id", "memory-1")
				put("content", "Original memory")
				put("tags", buildJsonArray {})
				put("metadata", buildJsonObject {})
			}
		val source =
			FakeSystemSource(
				mapOf(
					"memory.stats" to buildJsonObject { put("totalMemories", 1) },
					"memory.list" to buildJsonObject { put("total", 1); put("items", buildJsonArray { add(memory) }) },
					"memory.get" to memory,
				),
				enqueueSuccess = false,
			)
		val repository = ClaraRepository(source)
		setContent { ClaraTheme { MemoryScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Original memory").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Original memory").performClick()
		onNode(hasText("Original memory") and hasSetTextAction()).performTextReplacement("Retry this memory")
		onNodeWithText("Save memory").performClick()
		onNodeWithText("Could not queue memory change").assertIsDisplayed()
		runOnIdle {
			assertTrue(source.loadDraft("memory:memory-1")?.contains("Retry this memory") == true)
			source.enqueueSuccess = true
		}
		onNodeWithText("Save memory").performClick()
		onNodeWithText("Memory update queued").assertIsDisplayed()
		runOnIdle {
			assertNull(source.loadDraft("memory:memory-1"))
			assertNull(source.loadDraft("memory:active-editor"))
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun memoryEditorRejectsUnpersistedOpenTypingAndDiscard() = runComposeUiTest {
		val memory =
			buildJsonObject {
				put("id", "memory-1")
				put("content", "Original memory")
				put("tags", buildJsonArray {})
				put("metadata", buildJsonObject {})
			}
		val source =
			FakeSystemSource(
				mapOf(
					"memory.stats" to buildJsonObject { put("totalMemories", 1) },
					"memory.list" to buildJsonObject { put("total", 1); put("items", buildJsonArray { add(memory) }) },
					"memory.get" to memory,
				),
				draftSaveSuccess = false,
			)
		setContent { ClaraTheme { MemoryScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Original memory").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Original memory").performClick()
		onNodeWithText("Couldn’t open this memory editor", substring = true).assertIsDisplayed()
		onNodeWithText("New memory").assertIsDisplayed()

		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithText("Original memory").performClick()
		onNode(hasText("Original memory") and hasSetTextAction()).performTextReplacement("Durable memory")
		runOnIdle {
			assertTrue(source.loadDraft("memory:memory-1")?.contains("Durable memory") == true)
			source.draftSaveSuccess = false
		}
		onNode(hasText("Durable memory") and hasSetTextAction()).performTextReplacement("Must not appear")
		onNodeWithText("Couldn’t save this memory draft locally", substring = true).assertIsDisplayed()
		runOnIdle { assertTrue(source.loadDraft("memory:memory-1")?.contains("Durable memory") == true) }

		onNodeWithText("Discard draft").performClick()
		onNodeWithText("Couldn’t discard this memory draft locally", substring = true).assertIsDisplayed()
		onNodeWithText("Save memory").assertExists()
		runOnIdle {
			assertTrue(source.loadDraft("memory:memory-1")?.contains("Durable memory") == true)
			assertTrue(source.loadDraft("memory:active-editor") == "memory-1")
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun rejectedSkillSaveStaysVisibleAndRetryableWithItsDraft() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"skills.list" to
						buildJsonArray {
							add(
								buildJsonObject {
									put("id", "research")
									put("name", "Research")
									put("description", "Use reliable sources")
									put("content", "Use primary sources.")
									put("source", "overlay")
									put("disabled", false)
									put("hasCore", true)
									put("hasOverlay", true)
								},
							)
						},
				),
				enqueueSuccess = false,
			)
		val repository = ClaraRepository(source)
		setContent { ClaraTheme { SkillsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Research").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Research").performClick()
		onNodeWithText("Use primary sources.").performTextReplacement("Retry these instructions")
		onNodeWithText("Save skill").performClick()
		onNodeWithText("Could not queue skill change").assertIsDisplayed()
		runOnIdle {
			assertTrue(source.loadDraft("skill:research")?.contains("Retry these instructions") == true)
			source.enqueueSuccess = true
		}
		onNodeWithText("Save skill").performClick()
		onNodeWithText("Skill update queued").assertIsDisplayed()
		runOnIdle {
			assertNull(source.loadDraft("skill:research"))
			assertNull(source.loadDraft("skill:active-editor"))
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun skillEditorRejectsUnpersistedOpenTypingAndDiscard() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"skills.list" to buildJsonArray {
						add(buildJsonObject {
							put("id", "research")
							put("name", "Research")
							put("description", "Use reliable sources")
							put("content", "Use primary sources.")
							put("source", "overlay")
							put("disabled", false)
							put("hasCore", true)
							put("hasOverlay", true)
						})
					},
				),
				draftSaveSuccess = false,
			)
		setContent { ClaraTheme { SkillsScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Research").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Research").performClick()
		onNodeWithText("Couldn’t open this skill editor", substring = true).assertIsDisplayed()
		onNodeWithText("New skill").assertIsDisplayed()

		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithText("Research").performClick()
		onNodeWithText("Use primary sources.").performTextReplacement("Durable instructions")
		runOnIdle {
			assertTrue(source.loadDraft("skill:research")?.contains("Durable instructions") == true)
			source.draftSaveSuccess = false
		}
		onNode(hasText("Durable instructions") and hasSetTextAction()).performTextReplacement("Must not appear")
		onNodeWithText("Couldn’t save this skill draft locally", substring = true).assertIsDisplayed()
		runOnIdle { assertTrue(source.loadDraft("skill:research")?.contains("Durable instructions") == true) }

		onNodeWithText("Discard draft").performClick()
		onNodeWithText("Couldn’t discard this skill draft locally", substring = true).assertIsDisplayed()
		onNodeWithText("Save skill").assertExists()
		runOnIdle {
			assertTrue(source.loadDraft("skill:research")?.contains("Durable instructions") == true)
			assertTrue(source.loadDraft("skill:active-editor") == "research")
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun editedMemoryAndDraftSurviveSavedStateRestoration() = runComposeUiTest {
		val memory = buildJsonObject {
			put("id", "memory-1")
			put("content", "Original memory")
			put("tags", buildJsonArray { add(JsonPrimitive("preference")) })
			put("metadata", buildJsonObject {})
		}
		val source =
			FakeSystemSource(
				mapOf(
					"memory.stats" to buildJsonObject { put("totalMemories", 1) },
					"memory.list" to buildJsonObject {
						put("total", 1)
						put("items", buildJsonArray { add(memory) })
					},
					"memory.get" to memory,
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { MemoryScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Original memory").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Original memory").performClick()
		onNode(hasText("Original memory") and hasSetTextAction()).performTextReplacement("Restored memory")
		runOnIdle { assertTrue(source.loadDraft("memory:memory-1")?.contains("Restored memory") == true) }
		restoration.emulateSaveAndRestore()

		onNodeWithText("Edit memory").assertExists()
		onNode(hasText("Restored memory") and hasSetTextAction()).assertExists()
		onNodeWithText("Discard draft").performClick()
		runOnIdle {
			assertNull(source.loadDraft("memory:memory-1"))
			assertNull(source.loadDraft("memory:active-editor"))
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun editedSkillAndDraftSurviveSavedStateRestoration() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"skills.list" to buildJsonArray {
						add(buildJsonObject {
							put("id", "research")
							put("name", "Research")
							put("description", "Use reliable sources")
							put("content", "Use primary sources.")
							put("source", "overlay")
							put("disabled", false)
							put("hasCore", true)
							put("hasOverlay", true)
						})
					},
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { SkillsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Research").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Research").performClick()
		onNodeWithText("Use primary sources.").performTextReplacement("Restored instructions")
		runOnIdle { assertTrue(source.loadDraft("skill:research")?.contains("Restored instructions") == true) }
		restoration.emulateSaveAndRestore()

		onNodeWithText("Save skill").assertExists()
		onNode(hasText("Restored instructions") and hasSetTextAction()).assertExists()
		onNodeWithText("Discard draft").performClick()
		runOnIdle {
			assertNull(source.loadDraft("skill:research"))
			assertNull(source.loadDraft("skill:active-editor"))
		}
	}
}

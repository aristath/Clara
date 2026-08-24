package clara.app.ui.screens

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class AdvancedSettingsModelTest {
	private val device = parseClaraSettings(
		Json.parseToJsonElement(
			"""
			{"userPreferences":{"contextSize":1,"workspace":"/w"},"device":{
			 "llmBaseUrl":"x","defaultModel":"m",
			 "autonomy":{"generic":{"enabled":false,"intervalMs":9000,"minIdleMs":8000},"user":{"enabled":true,"intervalMs":7000,"minIdleMs":6000}},
			 "toolIntentGuard":{"enabled":true,"preTurnPhrases":["check","verify"],"postTurnPhrases":["I will save"]},
			 "toolPermissions":{"profiles":{"chat":{"default":"allow","tools":{"shell":"deny"}},"autonomy":{"default":"deny","tools":{}}}},
			 "memoryStore":{"mem0":{"userId":"user-1","collectionName":"memories","vectorStoreProvider":"pgvector","vectorStoreConfig":{"host":"db"},"embeddingModel":"embed","embeddingApiKeyConfigured":true,"embeddingDims":1024,"llmApiKeyConfigured":true,"disableHistory":false,"infer":true,"duplicateThreshold":0.91}}
			}}
			""".trimIndent(),
		) as JsonObject,
	)!!.device

	@Test
	fun `automation emits normalized phrases and exact moments`() {
		val draft = device.toAutomationDraft().copy(preTurnPhrases = " check\nVERIFY\ncheck ")

		assertNull(draft.validationError())
		val patch = draft.mutationPayload()["patch"] as JsonObject
		assertEquals("[\"check\",\"VERIFY\"]", ((patch["toolIntentGuard"] as JsonObject)["preTurnPhrases"]).toString())
		assertEquals("9000", (((patch["autonomy"] as JsonObject)["generic"] as JsonObject)["intervalMs"]).toString())
		assertEquals("Generic interval must be at least 1000 ms", draft.copy(genericIntervalMs = "999").validationError())
	}

	@Test
	fun `memory payload preserves configured secrets until replacements are supplied`() {
		val draft = device.toMemoryStoreDraft()

		assertTrue(draft.embeddingApiKeyConfigured)
		assertTrue(draft.llmApiKeyConfigured)
		assertNull(draft.validationError())
		val memoryStore = (draft.mutationPayload()["patch"] as JsonObject)["memoryStore"] as JsonObject
		val mem0 = memoryStore["mem0"] as JsonObject
		assertFalse(mem0.containsKey("embeddingApiKey"))
		assertFalse(mem0.containsKey("llmApiKey"))
		assertEquals("db", (mem0["vectorStoreConfig"] as JsonObject)["host"]?.toString()?.trim('"'))
		val replacementStore =
			(draft.copy(embeddingApiKey = "new-key").mutationPayload()["patch"] as JsonObject)["memoryStore"] as JsonObject
		val replacement = replacementStore["mem0"] as JsonObject
		assertEquals("new-key", replacement["embeddingApiKey"]?.toString()?.trim('"'))
		assertEquals("Vector store config must be a JSON object", draft.copy(vectorStoreConfig = "[]").validationError())
	}

	@Test
	fun `tool policies preserve explicit overrides and support inheritance`() {
		val draft = device.toToolPermissionsDraft()
		assertEquals("deny", draft.permission("chat", "shell"))
		assertEquals("allow", draft.permission("chat", "files"))
		val changed = draft.withPermission("chat", "shell", null).withDefault("chat", "deny")
		assertEquals("deny", changed.permission("chat", "shell"))
		val patch = changed.mutationPayload()["patch"] as JsonObject
		val chat = ((((patch["toolPermissions"] as JsonObject)["profiles"] as JsonObject)["chat"]) as JsonObject)
		assertEquals("deny", chat["default"]?.toString()?.trim('"'))
		assertEquals("{}", chat["tools"].toString())
	}

	@Test
	fun `tool catalog skips malformed entries`() {
		val value = Json.parseToJsonElement(
			"""{"tools":[{"name":"shell","description":"Run commands","category":"System","source":"builtin"},{"description":"bad"}]}""",
		) as JsonObject
		val tools = parseToolCatalog(value)
		assertEquals(listOf("shell"), tools.map { it.name })
	}
}

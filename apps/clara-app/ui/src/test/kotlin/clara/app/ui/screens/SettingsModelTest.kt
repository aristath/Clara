package clara.app.ui.screens

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class SettingsModelTest {
	private val snapshot = Json.parseToJsonElement(
		"""
		{
		  "defaultModel":"clara",
			  "userPreferences":{"contextSize":32768,"workspace":"/srv/clara","contextCompaction":{"enabled":true,"model":"summary-model","reservePercent":30,"keepRecentTokens":12000,"summaryMaxTokens":4000},"memoryContext":{"enabled":false,"limit":8,"minScore":0.42,"maxChars":2400,"timeoutMs":2200}},
		  "device":{
		    "llmBaseUrl":"http://router/v1","llmApiKeyConfigured":true,"defaultModel":"clara",
		    "urlSummarizerBaseUrl":"http://summary","browserSearchBaseUrl":"http://search","activityHeartbeatMs":1200,
		    "soulUpdate":{"enabled":false},"pipe":{"enabled":true,"port":4200},
		    "mcpServers":[{"name":"private","transport":"http","url":"https://mcp.example","headers":{"AuthorizationConfigured":true,"X-Label":"safe"}}],
		    "autonomy":{"generic":{"enabled":false,"intervalMs":9000,"minIdleMs":8000},"user":{"enabled":true,"intervalMs":7000,"minIdleMs":6000}},
		    "toolPermissions":{"profiles":{"chat":{"default":"allow","tools":{}}}},
		    "toolIntentGuard":{"enabled":true,"preTurnPhrases":["check"],"postTurnPhrases":[]},
		    "memoryStore":{"mem0":{"embeddingModel":"local","embeddingApiKeyConfigured":true}}
		  }
		}
		""".trimIndent(),
	) as JsonObject

	@Test
	fun `parser preserves every mobile settings section without secret values`() {
		val settings = parseClaraSettings(snapshot)!!

		assertEquals(32768, settings.user.contextSize)
		assertEquals("summary-model", settings.user.contextCompaction.model)
		assertEquals(30, settings.user.contextCompaction.reservePercent)
		assertEquals(12000, settings.user.contextCompaction.keepRecentTokens)
		assertEquals(4000, settings.user.contextCompaction.summaryMaxTokens)
		assertFalse(settings.user.memoryContext.enabled)
		assertEquals(0.42, settings.user.memoryContext.minScore)
		assertTrue(settings.device.llmApiKeyConfigured)
		assertFalse(settings.device.soulUpdateEnabled)
		assertEquals(4200, settings.device.pipePort)
		assertEquals(1, settings.device.mcpServers.single().configuredSecrets)
		assertEquals(9000, settings.device.autonomy.getValue("generic").intervalMs)
		assertTrue(settings.device.toolPermissions.isNotEmpty())
		assertTrue(settings.device.toolIntentGuard.isNotEmpty())
		assertTrue(settings.device.memoryStore.isNotEmpty())
		assertFalse(settings.toString().contains("Bearer"))
	}

	@Test
	fun `missing optional settings use the same defaults as Core`() {
		val minimal = Json.parseToJsonElement(
			"""{"userPreferences":{"contextSize":0,"workspace":"/tmp"},"device":{"llmBaseUrl":"x","defaultModel":"m"}}""",
		) as JsonObject

		val settings = parseClaraSettings(minimal)!!

		assertTrue(settings.user.memoryContext.enabled)
		assertTrue(settings.user.contextCompaction.enabled)
		assertEquals("", settings.user.contextCompaction.model)
		assertEquals(25, settings.user.contextCompaction.reservePercent)
		assertEquals(5, settings.user.memoryContext.limit)
		assertEquals(1500, settings.device.activityHeartbeatMs)
		assertTrue(settings.device.soulUpdateEnabled)
		assertTrue(settings.device.pipeEnabled)
		assertEquals(4100, settings.device.pipePort)
		assertEquals(1_800_000, settings.device.autonomy.getValue("generic").intervalMs)
	}

	@Test
	fun `user draft validates and emits a scoped exact patch`() {
		val draft = parseClaraSettings(snapshot)!!.user.toDraft()

		assertNull(draft.validationError())
		val payload = draft.mutationPayload()
		assertEquals("user", payload["scope"]?.toString()?.trim('"'))
		assertEquals(32768, ((payload["patch"] as JsonObject)["contextSize"]?.toString()?.toInt()))
		val compaction = ((payload["patch"] as JsonObject)["contextCompaction"] as JsonObject)
		assertEquals("summary-model", compaction["model"]?.toString()?.trim('"'))
		assertEquals(30, compaction["reservePercent"]?.toString()?.toInt())
		assertEquals(
			"Context reserve must be between 5 and 50 percent",
			draft.copy(contextCompactionReservePercent = "51").validationError(),
		)
		assertEquals("Memory score must be between 0 and 1", draft.copy(memoryMinScore = "1.1").validationError())
		assertEquals("Workspace is required", draft.copy(workspace = " ").validationError())
	}

	@Test
	fun `runtime draft never clears a configured secret unless replacement is entered`() {
		val draft = parseClaraSettings(snapshot)!!.device.toRuntimeDraft()

		assertNull(draft.validationError())
		val patch = draft.mutationPayload()["patch"] as JsonObject
		assertFalse(patch.containsKey("llmApiKey"))
		val replacement = draft.copy(llmApiKey = "new-secret").mutationPayload()["patch"] as JsonObject
		assertEquals("new-secret", replacement["llmApiKey"]?.toString()?.trim('"'))
		assertEquals("Heartbeat must be at least 100 ms", draft.copy(activityHeartbeatMs = "99").validationError())
		assertEquals("Pipe port must be between 1 and 65535", draft.copy(pipePort = "0").validationError())
	}
}

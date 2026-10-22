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
			  "userPreferences":{"workspace":"/srv/clara"},
		  "device":{
		    "contextSize":32768,"memoryContext":{"enabled":false,"user":{"limit":8,"minScore":0.42},"assistant":{"limit":0,"minScore":0.9},"timeoutMs":2200},
		    "llmBaseUrl":"http://router/v1","llmApiKeyConfigured":true,"defaultModel":"clara",
		    "urlSummarizerBaseUrl":"http://summary","browserSearchBaseUrl":"http://search","activityHeartbeatMs":1200,
		    "soulUpdate":{"enabled":false},"pipe":{"enabled":true,"port":4200},
		    "mcpServers":[{"name":"private","transport":"http","url":"https://mcp.example","headers":{"AuthorizationConfigured":true,"X-Label":"safe"}}],
		    "autonomy":{"generic":{"enabled":false,"intervalMs":9000,"minIdleMs":8000},"user":{"enabled":true,"intervalMs":7000,"minIdleMs":6000}},
		    "toolPermissions":{"profiles":{"chat":{"default":"allow","tools":{}}}},
		    "memoryStore":{"mem0":{"embeddingModel":"local","embeddingApiKeyConfigured":true}}
		  }
		}
		""".trimIndent(),
	) as JsonObject

	@Test
	fun `parser preserves every mobile settings section without secret values`() {
		val settings = parseClaraSettings(snapshot)!!

		assertEquals(32768, settings.device.contextSize)
		assertFalse(settings.device.memoryContext.enabled)
		assertEquals(0.42, settings.device.memoryContext.userMinScore)
		assertTrue(settings.device.llmApiKeyConfigured)
		assertFalse(settings.device.soulUpdateEnabled)
		assertEquals(4200, settings.device.pipePort)
		assertEquals(1, settings.device.mcpServers.single().configuredSecrets)
		assertEquals(9000, settings.device.autonomy.getValue("generic").intervalMs)
		assertTrue(settings.device.toolPermissions.isNotEmpty())
		assertTrue(settings.device.memoryStore.isNotEmpty())
		assertFalse(settings.toString().contains("Bearer"))
	}

	@Test
	fun `missing optional settings use the same defaults as Core`() {
		val minimal = Json.parseToJsonElement(
			"""{"userPreferences":{"workspace":"/tmp"},"device":{"llmBaseUrl":"x","defaultModel":"m"}}""",
		) as JsonObject

		val settings = parseClaraSettings(minimal)!!

		assertTrue(settings.device.memoryContext.enabled)
		assertEquals(3, settings.device.memoryContext.userLimit)
		assertEquals(1, settings.device.memoryContext.assistantLimit)
		assertEquals(0.8, settings.device.memoryContext.assistantMinScore)
		assertEquals(1500, settings.device.activityHeartbeatMs)
		assertTrue(settings.device.soulUpdateEnabled)
		assertTrue(settings.device.pipeEnabled)
		assertEquals(4100, settings.device.pipePort)
		assertEquals(1_800_000, settings.device.autonomy.getValue("generic").intervalMs)
	}

	@Test
	fun `context draft separates global policy from account preferences`() {
		val draft = parseClaraSettings(snapshot)!!.toContextDraft()

		assertNull(draft.validationError())
		val payload = draft.mutationPayload()
		assertEquals("device", payload["scope"]?.toString()?.trim('"'))
		assertEquals(32768, ((payload["patch"] as JsonObject)["contextSize"]?.toString()?.toInt()))
		assertFalse((payload["patch"] as JsonObject).containsKey("contextCompaction"))
		assertFalse((payload["patch"] as JsonObject).containsKey("workspace"))
		val preferences = draft.preferenceMutationPayload()
		assertEquals("user", preferences["scope"]?.toString()?.trim('"'))
		assertEquals(setOf("workspace"), (preferences["patch"] as JsonObject).keys)
		val memory = (payload["patch"] as JsonObject)["memoryContext"] as JsonObject
		assertEquals("0", (memory["assistant"] as JsonObject)["limit"].toString())
		assertFalse(memory.containsKey("maxChars"))
		assertNull(draft.copy(memoryUserLimit = "0").validationError())

		assertEquals("Memory relevance must be between -1 and 1", draft.copy(memoryUserMinScore = "1.1").validationError())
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

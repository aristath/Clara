package clara.app.ui.screens

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class McpSettingsModelTest {
	private val snapshot = Json.parseToJsonElement(
		"""
		{"userPreferences":{"contextSize":1,"workspace":"/w"},"device":{"llmBaseUrl":"x","defaultModel":"m","mcpServers":[
		 {"name":"private","title":"Private records","description":"Read private account records","transport":"http","url":"https://mcp.example","headers":{"AuthorizationConfigured":true,"X-Label":"safe"}},
		 {"name":"files","command":"npx","args":["-y","files-mcp"],"env":{"API_TOKENConfigured":true,"MODE":"safe"}}
		]}}
		""".trimIndent(),
	) as JsonObject

	@Test
	fun `rejects oversized discovery metadata`() {
		assertEquals(
			"Title must be at most 120 characters",
			McpServerDraft(name = "search", title = "x".repeat(121), endpoint = "https://mcp.example").validationError(),
		)
		assertEquals(
			"Description must be at most 500 characters",
			McpServerDraft(name = "search", description = "x".repeat(501), endpoint = "https://mcp.example").validationError(),
		)
	}

	@Test
	fun `parser restores configured key names without inventing secret values`() {
		val servers = parseClaraSettings(snapshot)!!.device.mcpServers
		assertEquals("Private records", servers[0].title)
		assertEquals("Read private account records", servers[0].description)
		assertEquals("Authorization", servers[0].headers[0].key)
		assertTrue(servers[0].headers[0].configured)
		assertEquals("", servers[0].headers[0].value)
		assertEquals(listOf("-y", "files-mcp"), servers[1].args)
		assertEquals(1, servers[1].configuredSecrets)
	}

	@Test
	fun `unchanged configured credentials are omitted while visible values are merged`() {
		val payload = parseClaraSettings(snapshot)!!.device.mcpServers[0].toDraft().upsertPayload()
		val mcp = payload["mcp"] as JsonObject
		val server = mcp["server"] as JsonObject
		assertEquals("Private records", server["title"]?.toString()?.trim('"'))
		assertEquals("Read private account records", server["description"]?.toString()?.trim('"'))
		val headers = server["headers"] as JsonObject
		assertFalse(headers.containsKey("Authorization"))
		assertEquals("safe", headers["X-Label"]?.toString()?.trim('"'))
		assertEquals("private", mcp["originalName"]?.toString()?.trim('"'))
	}

	@Test
	fun `credential replacement and key removal are explicit`() {
		val original = parseClaraSettings(snapshot)!!.device.mcpServers[0].toDraft()
		val changed = original.copy(headers = original.headers.map { variable ->
			when (variable.key) {
				"Authorization" -> variable.copy(value = "Bearer replacement")
				else -> variable.copy(removed = true)
			}
		})
		val mcp = changed.upsertPayload()["mcp"] as JsonObject
		val server = mcp["server"] as JsonObject
		assertEquals("Bearer replacement", (server["headers"] as JsonObject)["Authorization"]?.toString()?.trim('"'))
		assertEquals(listOf("X-Label"), (mcp["removeHeaders"] as JsonArray).map { it.toString().trim('"') })
	}

	@Test
	fun `stdio payload uses one argument per line and validates variables`() {
		val draft = parseClaraSettings(snapshot)!!.device.mcpServers[1].toDraft()
		assertNull(draft.validationError())
		val server = (draft.upsertPayload()["mcp"] as JsonObject)["server"] as JsonObject
		assertEquals("[\"-y\",\"files-mcp\"]", server["args"].toString())
		assertEquals("Variable names must be unique", draft.copy(env = draft.env + draft.env.last()).validationError())
	}

	@Test
	fun `delete targets the original name after a rename`() {
		val payload = parseClaraSettings(snapshot)!!.device.mcpServers[0].toDraft().copy(name = "renamed").deletePayload()
		assertEquals("private", (payload["mcp"] as JsonObject)["name"]?.toString()?.trim('"'))
	}

	@Test
	fun `optimistic reducer renames servers and hides replacement credentials`() {
		val servers = parseClaraSettings(snapshot)!!.device.mcpServers
		val original = servers[0].toDraft()
		val changed = original.copy(
			name = "renamed",
			headers = original.headers.map { variable ->
				if (variable.key == "Authorization") variable.copy(value = "Bearer replacement") else variable
			},
		)
		val updated = servers.withQueuedUpsert(changed)
		assertEquals(listOf("renamed", "files"), updated.map { it.name })
		assertEquals("", updated[0].headers.first { it.key == "Authorization" }.value)
		assertTrue(updated[0].headers.first { it.key == "Authorization" }.configured)
		assertEquals(listOf("files"), updated.withoutServer("renamed").map { it.name })
	}
}

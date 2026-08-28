package clara.app.system.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class OfflineRpcProjectionTest {
	@Test
	fun `acknowledged projected writes require a canonical RPC refresh before retirement`() {
		assertEquals("settings.get", rpcRefreshAfterWrite("settings.update"))
		assertEquals("profile.get", rpcRefreshAfterWrite("profile.update"))
		assertEquals("skills.list", rpcRefreshAfterWrite("skill.reset"))
		assertEquals(null, rpcRefreshAfterWrite("todo.update"))
	}

	@Test
	fun `queued skill lifecycle projects over the cached catalog`() {
		val canonical =
			Json.parseToJsonElement(
				"""[{"id":"built-in","name":"Custom","description":"overlay","content":"custom body","source":"overlay","disabled":false,"hasCore":true,"hasOverlay":true,"coreSnapshot":{"name":"Built in","description":"core","content":"core body","disabled":false}},{"id":"custom","name":"Custom only","description":"","content":"body","source":"overlay","disabled":false,"hasCore":false,"hasOverlay":true}]""",
			)
		val projected =
			projectOfflineRpc(
				"skills.list",
				canonical,
				listOf(
					change("skill.reset", """{"id":"built-in"}"""),
					change("skill.delete", """{"id":"custom"}"""),
					change("skill.create", """{"id":"new","name":"New","description":"queued","content":"instructions","disabled":false}"""),
					change("skill.update", """{"id":"new","name":"Updated","description":"queued","content":"instructions","disabled":true}"""),
				),
			) as JsonArray
		val rows = projected.map { it.jsonObject }.associateBy { it["id"]!!.jsonPrimitive.content }

		assertEquals("Built in", rows["built-in"]!!["name"]!!.jsonPrimitive.content)
		assertEquals("core body", rows["built-in"]!!["content"]!!.jsonPrimitive.content)
		assertEquals("false", rows["built-in"]!!["hasOverlay"]!!.jsonPrimitive.content)
		assertFalse("custom" in rows)
		assertEquals("Updated", rows["new"]!!["name"]!!.jsonPrimitive.content)
		assertEquals("true", rows["new"]!!["disabled"]!!.jsonPrimitive.content)
	}

	@Test
	fun `queued skill create mirrors Core collision naming`() {
		val canonical = Json.parseToJsonElement("""[{"id":"same"},{"id":"same-2"}]""")
		val projected =
			projectOfflineRpc(
				"skills.list",
				canonical,
				listOf(change("skill.create", """{"id":"same","name":"Queued","content":"body"}""")),
			) as JsonArray

		assertTrue(projected.map { it.jsonObject["id"]!!.jsonPrimitive.content }.contains("same-3"))
	}

	@Test
	fun `queued settings patches project over cached values without exposing secrets`() {
		val canonical =
			json(
				"""{"userPreferences":{"contextSize":4096,"workspace":"old","memoryContext":{"enabled":true,"limit":5}},"device":{"llmBaseUrl":"http://old","llmApiKeyConfigured":false,"defaultModel":"old","pipe":{"enabled":true,"port":4100},"memoryStore":{"mem0":{"embeddingApiKeyConfigured":false}}}}""",
			)
		val queued =
			listOf(
				change("settings.update", """{"scope":"user","patch":{"workspace":"new","memoryContext":{"limit":9}}}"""),
				change(
					"settings.update",
					"""{"scope":"device","patch":{"llmBaseUrl":"http://new","llmApiKey":"private-value","pipe":{"port":4200},"memoryStore":{"mem0":{"embeddingApiKey":"embed-secret"}}}}""",
				),
			)

		val projected = projectOfflineRpc("settings.get", canonical, queued).jsonObject

		assertEquals("new", projected["userPreferences"]!!.jsonObject["workspace"]!!.jsonPrimitive.content)
		assertEquals("9", projected["userPreferences"]!!.jsonObject["memoryContext"]!!.jsonObject["limit"]!!.jsonPrimitive.content)
		assertEquals("http://new", projected["device"]!!.jsonObject["llmBaseUrl"]!!.jsonPrimitive.content)
		assertEquals("true", projected["device"]!!.jsonObject["llmApiKeyConfigured"]!!.jsonPrimitive.content)
		assertEquals("4200", projected["device"]!!.jsonObject["pipe"]!!.jsonObject["port"]!!.jsonPrimitive.content)
		val encoded = projected.toString()
		assertFalse(encoded.contains("private-value"))
		assertFalse(encoded.contains("embed-secret"))
		assertTrue(encoded.contains("embeddingApiKeyConfigured"))
	}

	@Test
	fun `queued MCP edits preserve configured secrets and apply rename and removal`() {
		val canonical =
			json(
				"""{"userPreferences":{},"device":{"mcpServers":[{"name":"old","transport":"http","url":"https://old","headers":{"AuthorizationConfigured":true,"X-Old":"remove","X-Keep":"yes"}}]}}""",
			)
		val upsert =
			change(
				"settings.update",
				"""{"scope":"device","patch":{},"mcp":{"action":"upsert","originalName":"old","server":{"name":"new","transport":"http","url":"https://new","headers":{"Authorization":"new-secret","X-New":"visible"}},"removeHeaders":["X-Old"]}}""",
			)

		val projected = projectOfflineRpc("settings.get", canonical, listOf(upsert)).jsonObject
		val server = projected["device"]!!.jsonObject["mcpServers"]!!.let { it as kotlinx.serialization.json.JsonArray }.single().jsonObject
		val headers = server["headers"]!!.jsonObject

		assertEquals("new", server["name"]!!.jsonPrimitive.content)
		assertEquals("https://new", server["url"]!!.jsonPrimitive.content)
		assertEquals("true", headers["AuthorizationConfigured"]!!.jsonPrimitive.content)
		assertEquals("yes", headers["X-Keep"]!!.jsonPrimitive.content)
		assertEquals("visible", headers["X-New"]!!.jsonPrimitive.content)
		assertFalse("X-Old" in headers)
		assertFalse(projected.toString().contains("new-secret"))

		val deleted =
			projectOfflineRpc(
				"settings.get",
				projected,
				listOf(change("settings.update", """{"scope":"device","patch":{},"mcp":{"action":"delete","name":"new"}}""")),
			).jsonObject
		assertEquals(0, (deleted["device"]!!.jsonObject["mcpServers"] as kotlinx.serialization.json.JsonArray).size)
	}

	@Test
	fun `queued profile writes expose label and PIN configuration but never the PIN`() {
		val canonical = json("""{"id":"ari","label":"Old","pinConfigured":false}""")
		val projected =
			projectOfflineRpc(
				"profile.get",
				canonical,
				listOf(change("profile.update", """{"label":"Aristeidis","pin":"1234"}""")),
			).jsonObject

		assertEquals("Aristeidis", projected["label"]!!.jsonPrimitive.content)
		assertEquals("true", projected["pinConfigured"]!!.jsonPrimitive.content)
		assertFalse(projected.toString().contains("1234"))
	}

	private fun change(operation: String, payload: String) =
		OfflineQueuedMutation(operation, json(payload))

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value).jsonObject
}

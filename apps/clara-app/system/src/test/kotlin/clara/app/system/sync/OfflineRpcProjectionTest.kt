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
		assertEquals("connect.devices", rpcRefreshAfterWrite("device.revoke"))
		assertEquals("identity.get", rpcRefreshAfterWrite("identity.restore"))
		assertEquals(null, rpcRefreshAfterWrite("todo.update"))
	}

	@Test
	fun `queued identity edits and restores project document and version history`() {
		val document = json("""{"soul":"Original Clara","user":"Original Ari","versions":{"soul":2,"user":5}}""")
		val soulVersions =
			json(
				"""{"versions":[{"version":2,"content":"Original Clara","updatedAt":200},{"version":1,"content":"First Clara","updatedAt":100}]}""",
			)
		val queued =
			listOf(
				change("identity.update", """{"soul":"Edited offline","user":"Edited user"}"""),
				change(
					"identity.restore",
					"""{"target":"soul","version":1,"$LOCAL_IDENTITY_CONTENT":"First Clara"}""",
				),
			)

		val projectedDocument = projectOfflineRpc("identity.get", document, queued).jsonObject
		assertEquals("First Clara", projectedDocument["soul"]!!.jsonPrimitive.content)
		assertEquals("Edited user", projectedDocument["user"]!!.jsonPrimitive.content)
		assertEquals("4", projectedDocument["versions"]!!.jsonObject["soul"]!!.jsonPrimitive.content)
		assertEquals("6", projectedDocument["versions"]!!.jsonObject["user"]!!.jsonPrimitive.content)

		val projectedVersions =
			projectOfflineRpc(
				"identity.versions",
				soulVersions,
				queued,
				json("""{"target":"soul"}"""),
				now = 1_000,
			).jsonObject
		val versions = (projectedVersions["versions"] as JsonArray).map { it.jsonObject }
		assertEquals(listOf("4", "3", "2", "1"), versions.map { it["version"]!!.jsonPrimitive.content })
		assertEquals(listOf("First Clara", "Edited offline", "Original Clara", "First Clara"), versions.map { it["content"]!!.jsonPrimitive.content })
		assertEquals("1000", versions.first()["updatedAt"]!!.jsonPrimitive.content)
	}

	@Test
	fun `queued identity history skips damaged revision numbers from the canonical snapshot`() {
		val document = json("""{"soul":"Recovered soul","user":"User","versions":{"soul":1,"user":2},"nextVersions":{"soul":3,"user":3}}""")
		val history = json("""{"versions":[{"version":1,"content":"Recovered soul","updatedAt":100}],"nextVersion":3}""")
		val queued = listOf(
			change("identity.update", """{"soul":"First edit","expectedVersions":{"soul":1}}"""),
			change("identity.restore", """{"target":"soul","version":1,"expectedVersion":3,"$LOCAL_IDENTITY_CONTENT":"Recovered soul"}"""),
		)
		val projected = projectOfflineRpc("identity.get", document, queued).jsonObject
		assertEquals("4", projected["versions"]!!.jsonObject["soul"]!!.jsonPrimitive.content)
		assertEquals("5", projected["nextVersions"]!!.jsonObject["soul"]!!.jsonPrimitive.content)
		assertEquals("2", projected["versions"]!!.jsonObject["user"]!!.jsonPrimitive.content)
		val projectedHistory = projectOfflineRpc("identity.versions", history, queued, json("""{"target":"soul"}""")).jsonObject
		assertEquals(listOf("4", "3", "1"), (projectedHistory["versions"] as JsonArray).map { it.jsonObject["version"]!!.jsonPrimitive.content })
		assertEquals("5", projectedHistory["nextVersion"]!!.jsonPrimitive.content)
	}

	@Test
	fun `queued device revocations remain visible over cached pairing state`() {
		val canonical =
			json(
				"""{"devices":[{"id":1,"label":"Phone","user":"ari","pubkey":"one","createdAt":1,"revoked":false},{"id":2,"label":"Tablet","user":"ari","pubkey":"two","createdAt":2,"revoked":false}]}""",
			)
		val one =
			projectOfflineRpc(
				"connect.devices",
				canonical,
				listOf(change("device.revoke", """{"id":1}""")),
			).jsonObject
		val oneDevices = (one["devices"] as JsonArray).map { it.jsonObject }
		assertEquals("true", oneDevices.first { it["id"]!!.jsonPrimitive.content == "1" }["revoked"]!!.jsonPrimitive.content)
		assertEquals("false", oneDevices.first { it["id"]!!.jsonPrimitive.content == "2" }["revoked"]!!.jsonPrimitive.content)

		val all = projectOfflineRpc("connect.devices", canonical, listOf(change("device.revokeAll", "{}"))).jsonObject
		assertTrue((all["devices"] as JsonArray).all { it.jsonObject["revoked"]!!.jsonPrimitive.content == "true" })
	}

	@Test
	fun `queued reactions project only onto their owning chat`() {
		val canonical = json("""{"42":"thumbs_up","43":"heart"}""")
		val queued =
			listOf(
				change("message.reaction.clear", """{"messageId":42,"$LOCAL_REACTION_SESSION_ID":"chat-a"}"""),
				change("message.react", """{"messageId":44,"type":"thumbs_down","$LOCAL_REACTION_SESSION_ID":"chat-a"}"""),
				change("message.react", """{"messageId":45,"type":"heart","$LOCAL_REACTION_SESSION_ID":"chat-b"}"""),
			)

		val projected = projectOfflineRpc("sessions.reactions", canonical, queued, json("""{"sessionId":"chat-a"}""")).jsonObject
		assertFalse("42" in projected)
		assertEquals("heart", projected["43"]!!.jsonPrimitive.content)
		assertEquals("thumbs_down", projected["44"]!!.jsonPrimitive.content)
		assertFalse("45" in projected)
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
	fun `queued memory lifecycle projects across list item and stats reads`() {
		val localId = "local-memory-abc"
		val create =
			change(
				"memory.create",
				"""{"content":"Offline note","tags":["project"],"metadata":{"kind":"note"},"$LOCAL_RPC_ENTITY_ID":"$localId"}""",
			)
		val update = change("memory.update", """{"id":"$localId","content":"Edited offline","tags":["project","important"],"metadata":{"kind":"note"}}""")
		val reinforce = change("memory.reinforce", """{"id":"$localId","boost":0.2}""")
		val params = json("""{"limit":25,"offset":0,"tags":["project"]}""")
		val list =
			projectOfflineRpc(
				"memory.list",
				offlineRpcSeed("memory.list")!!,
				listOf(create, update, reinforce),
				params,
				now = 1_000,
			).jsonObject
		val item = (list["items"] as JsonArray).single().jsonObject

		assertEquals(1, list["total"]!!.jsonPrimitive.content.toInt())
		assertEquals(localId, item["id"]!!.jsonPrimitive.content)
		assertEquals("Edited offline", item["content"]!!.jsonPrimitive.content)
		assertEquals("0.7", item["salience"]!!.jsonPrimitive.content)
		assertFalse(item.toString().contains(LOCAL_RPC_ENTITY_ID))

		val detail =
			projectOfflineRpc(
				"memory.get",
				offlineRpcSeed("memory.get")!!,
				listOf(create, update),
				json("""{"id":"$localId"}"""),
				now = 1_000,
			).jsonObject
		assertEquals("Edited offline", detail["content"]!!.jsonPrimitive.content)

		val stats = projectOfflineRpc("memory.stats", offlineRpcSeed("memory.stats")!!, listOf(create)).jsonObject
		assertEquals("1", stats["totalMemories"]!!.jsonPrimitive.content)
		assertEquals("1", stats["recentMemories"]!!.jsonPrimitive.content)

		val deleted = projectOfflineRpc("memory.list", list, listOf(change("memory.delete", """{"id":"$localId"}""")), params).jsonObject
		assertEquals(0, (deleted["items"] as JsonArray).size)
		assertEquals("0", deleted["total"]!!.jsonPrimitive.content)
	}

	@Test
	fun `queued file lifecycle projects listings and text content across moves`() {
		val emptyRoot = json("""{"path":"","parentPath":null,"entries":[]}""")
		val create = change("file.create", """{"path":"draft.md","content":"first"}""")
		val write = change("file.write", """{"path":"draft.md","content":"second"}""")
		val rename =
			change(
				"file.rename",
				"""{"path":"draft.md","nextPath":"notes/final.md","$LOCAL_FILE_ENTRY":{"name":"draft.md","path":"draft.md","type":"file","sizeBytes":5,"extension":".md","textLike":true,"image":false}}""",
			)
		val root = projectOfflineRpc("files.list", emptyRoot, listOf(create, write, rename), json("""{"path":""}""")).jsonObject
		assertEquals(0, (root["entries"] as JsonArray).size)

		val notes =
			projectOfflineRpc(
				"files.list",
				json("""{"path":"notes","parentPath":"","entries":[]}"""),
				listOf(create, write, rename),
				json("""{"path":"notes"}"""),
			).jsonObject
		val moved = (notes["entries"] as JsonArray).single().jsonObject
		assertEquals("notes/final.md", moved["path"]!!.jsonPrimitive.content)
		assertEquals("5", moved["sizeBytes"]!!.jsonPrimitive.content)

		val oldContent = json("""{"path":"draft.md","name":"draft.md","sizeBytes":5,"updatedAt":"","mimeType":"text/plain","textLike":true,"image":false,"content":"first","truncated":false}""")
		val fallback = offlineRpcFallbackParams("files.read", json("""{"path":"notes/final.md"}"""), listOf(rename))!!
		assertEquals("draft.md", fallback["path"]!!.jsonPrimitive.content)
		val movedContent =
			projectOfflineRpc(
				"files.read",
				oldContent,
				listOf(write, rename),
				json("""{"path":"notes/final.md"}"""),
			).jsonObject
		assertEquals("notes/final.md", movedContent["path"]!!.jsonPrimitive.content)
		assertEquals("second", movedContent["content"]!!.jsonPrimitive.content)

		val deleted =
			projectOfflineRpc(
				"files.list",
				notes,
				listOf(change("file.delete", """{"path":"notes/final.md"}""")),
				json("""{"path":"notes"}"""),
			).jsonObject
		assertEquals(0, (deleted["entries"] as JsonArray).size)
	}

	@Test
	fun `queued directory rename retargets a cached nested listing`() {
		val cached =
			json(
				"""{"path":"old/sub","parentPath":"old","entries":[{"name":"note.txt","path":"old/sub/note.txt","type":"file","sizeBytes":3,"updatedAt":null,"extension":".txt","textLike":true,"image":false}]}""",
			)
		val rename = change("file.rename", """{"path":"old","nextPath":"new"}""")
		val fallback = offlineRpcFallbackParams("files.list", json("""{"path":"new/sub"}"""), listOf(rename))!!
		assertEquals("old/sub", fallback["path"]!!.jsonPrimitive.content)

		val projected = projectOfflineRpc("files.list", cached, listOf(rename), json("""{"path":"new/sub"}""")).jsonObject
		assertEquals("new/sub", projected["path"]!!.jsonPrimitive.content)
		assertEquals("new/sub/note.txt", (projected["entries"] as JsonArray).single().jsonObject["path"]!!.jsonPrimitive.content)

		val content =
			json(
				"""{"path":"old/sub/note.txt","name":"note.txt","sizeBytes":3,"updatedAt":"","mimeType":"text/plain","textLike":true,"image":false,"content":"hey","truncated":false}""",
			)
		val movedContent = projectOfflineRpc("files.read", content, listOf(rename), json("""{"path":"new/sub/note.txt"}""")).jsonObject
		assertEquals("new/sub/note.txt", movedContent["path"]!!.jsonPrimitive.content)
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

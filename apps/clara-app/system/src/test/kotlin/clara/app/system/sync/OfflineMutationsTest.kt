package clara.app.system.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class OfflineMutationsTest {
	@Test
	fun `identity restore content is retained locally but stripped from Core payload`() {
		val payload =
			buildJsonObject {
				put("target", "soul")
				put("version", 2)
				put(LOCAL_IDENTITY_CONTENT, "restored locally")
			}
		val ready = assertIs<OfflineWirePayload.Ready>(resolveOfflineWirePayload("identity.restore", payload) { _, _ -> null })

		assertEquals("soul", ready.payload["target"]!!.jsonPrimitive.content)
		assertEquals("2", ready.payload["version"]!!.jsonPrimitive.content)
		assertNull(ready.payload[LOCAL_IDENTITY_CONTENT])
	}

	@Test
	fun `reaction session ownership is retained locally but stripped from Core payload`() {
		val payload =
			buildJsonObject {
				put("messageId", 42)
				put("type", "heart")
				put(LOCAL_REACTION_SESSION_ID, "chat-a")
			}
		val ready = assertIs<OfflineWirePayload.Ready>(resolveOfflineWirePayload("message.react", payload) { _, _ -> null })

		assertEquals("42", ready.payload["messageId"]!!.jsonPrimitive.content)
		assertEquals("heart", ready.payload["type"]!!.jsonPrimitive.content)
		assertNull(ready.payload[LOCAL_REACTION_SESSION_ID])
	}

	@Test
	fun `retained transcript ids are stripped from session replacement sent to Core`() {
		val payload =
			buildJsonObject {
				put("sessionId", "chat-a")
				put(LOCAL_SESSION_RETAINED_IDS, buildJsonArray { add(JsonPrimitive("10")); add(JsonPrimitive("11")) })
				put(LOCAL_SESSION_REMOVED_IDS, buildJsonArray { add(JsonPrimitive("12")) })
				put("messages", buildJsonArray {})
			}
		val ready = assertIs<OfflineWirePayload.Ready>(resolveOfflineWirePayload("session.replace", payload) { _, _ -> null })

		assertEquals("chat-a", ready.payload["sessionId"]!!.jsonPrimitive.content)
		assertNull(ready.payload[LOCAL_SESSION_RETAINED_IDS])
		assertNull(ready.payload[LOCAL_SESSION_REMOVED_IDS])
	}

	@Test
	fun `clear chat captures only that sessions mirrored message identities`() {
		val prepared =
			prepareOfflineMutation(
				"session.clear",
				buildJsonObject { put("sessionId", "chat-a") },
				listOf(
					buildJsonObject { put("id", 10); put("session_id", "chat-a") },
					buildJsonObject { put("id", 11); put("session_id", "chat-b") },
					buildJsonObject { put("id", 12); put("session_id", "chat-a") },
				),
				emptyList(),
			) { "unused" }

		assertEquals(
			listOf("10", "12"),
			(prepared[LOCAL_SESSION_REMOVED_IDS] as JsonArray).map { it.jsonPrimitive.content },
		)
		val ready = assertIs<OfflineWirePayload.Ready>(resolveOfflineWirePayload("session.clear", prepared) { _, _ -> null })
		assertNull(ready.payload[LOCAL_SESSION_REMOVED_IDS])
	}

	@Test
	fun `todo create receives a stable private local identity and projects immediately`() {
		val prepared =
			prepareOfflineMutation(
				operation = "todo.create",
				payload = buildJsonObject { put("title", "Buy milk") },
				canonicalRows = emptyList(),
				queued = emptyList(),
				newClientRef = { "11111111-1111-4111-8111-111111111111" },
			)
		val localId = prepared[LOCAL_ENTITY_ID]!!.jsonPrimitive.int

		assertTrue(localId < 0)
		assertEquals("11111111-1111-4111-8111-111111111111", prepared[LOCAL_ENTITY_REF]!!.jsonPrimitive.content)
		val projected = projectOfflineRows("todos", emptyList(), listOf(OfflineQueuedMutation("todo.create", prepared))).single()
		assertEquals(localId, projected["id"]!!.jsonPrimitive.int)
		assertEquals("Buy milk", projected["title"]!!.jsonPrimitive.content)
		assertNull(projected[LOCAL_ENTITY_ID])
		assertNull(projected[LOCAL_ENTITY_REF])
	}

	@Test
	fun `local identities never collide with existing or queued rows`() {
		val refs = ArrayDeque(listOf("same", "different"))
		val first =
			prepareOfflineMutation("todo.create", JsonObject(emptyMap()), emptyList(), emptyList()) { "same" }
		val second =
			prepareOfflineMutation(
				"todo.create",
				JsonObject(emptyMap()),
				emptyList(),
				listOf(OfflineQueuedMutation("todo.create", first)),
			) { refs.removeFirst() }

		assertNotEquals(first[LOCAL_ENTITY_ID], second[LOCAL_ENTITY_ID])
		assertEquals("different", second[LOCAL_ENTITY_REF]!!.jsonPrimitive.content)
	}

	@Test
	fun `queued todo changes replay in order over the canonical mirror`() {
		val canonical =
			buildJsonObject {
				put("id", 7)
				put("title", "Old")
				put("done", false)
				put("dependencies", buildJsonArray { add(JsonPrimitive(1)) })
				put("due_at", buildJsonObject { put("year", 2026); put("month", 8); put("day", 28) })
			}
		val update =
			buildJsonObject {
				put("id", 7)
				put("title", "New")
				put("done", true)
				put("dependencyIds", JsonArray(emptyList()))
				put("dueAt", JsonNull)
			}
		val projected = projectOfflineRows("todos", listOf(canonical), listOf(OfflineQueuedMutation("todo.update", update))).single()

		assertEquals("New", projected["title"]!!.jsonPrimitive.content)
		assertEquals("true", projected["done"]!!.jsonPrimitive.content)
		assertEquals(JsonArray(emptyList()), projected["dependencyIds"])
		assertEquals(JsonNull, projected["dueAt"])
		assertNull(projected["dependencies"])
		assertNull(projected["due_at"])
	}

	@Test
	fun `todo updates capture only changed field bases from the projected row`() {
		val canonical =
			buildJsonObject {
				put("id", 7)
				put("title", "Original")
				put("description", "Unrelated")
				put("done", 0)
			}
		val prepared =
			prepareOfflineMutation(
				"todo.update",
				buildJsonObject { put("id", 7); put("title", "Changed on phone") },
				listOf(canonical),
				emptyList(),
			) { "unused" }

		assertEquals(
			buildJsonObject { put("title", "Original") },
			prepared["ifMatch"],
		)
	}

	@Test
	fun `causal todo updates use the preceding local projection as their base`() {
		val canonical = listOf(buildJsonObject { put("id", 7); put("title", "A") })
		val first =
			prepareOfflineMutation(
				"todo.update",
				buildJsonObject { put("id", 7); put("title", "B") },
				canonical,
				emptyList(),
			) { "unused" }
		val projected = projectOfflineRows("todos", canonical, listOf(OfflineQueuedMutation("todo.update", first)))
		val second =
			prepareOfflineMutation(
				"todo.update",
				buildJsonObject { put("id", 7); put("title", "C") },
				projected,
				listOf(OfflineQueuedMutation("todo.update", first)),
			) { "unused" }

		assertEquals("A", (first["ifMatch"] as JsonObject)["title"]!!.jsonPrimitive.content)
		assertEquals("B", (second["ifMatch"] as JsonObject)["title"]!!.jsonPrimitive.content)
	}

	@Test
	fun `delete captures a normalized full entity base and wire resolution handles local dependencies`() {
		val canonical =
			buildJsonObject {
				put("id", 7)
				put("title", "Delete me")
				put("description", "")
				put("done", 0)
				put("priority", "normal")
				put("tags", "[\"work\"]")
				put("dependencies", "[-8]")
				put("due_at", JsonNull)
				put("metadata", "{}")
				put("sort_order", "1024")
				put("archived_at", JsonNull)
				put("recurrence", JsonNull)
			}
		val prepared =
			prepareOfflineMutation(
				"todo.delete",
				buildJsonObject { put("id", 7) },
				listOf(canonical),
				emptyList(),
			) { "unused" }
		val base = prepared["ifMatch"] as JsonObject

		assertEquals(JsonArray(listOf(JsonPrimitive("work"))), base["tags"])
		assertEquals(JsonArray(listOf(JsonPrimitive(-8))), base["dependencyIds"])
		assertEquals("false", base["done"]!!.jsonPrimitive.content)
		assertEquals("false", base["archived"]!!.jsonPrimitive.content)
		val ready =
			assertIs<OfflineWirePayload.Ready>(
				resolveOfflineWirePayload("todo.delete", prepared) { entity, id ->
					if (entity == "todos" && id == -8) 80 else null
				},
			)
		assertEquals(80, (((ready.payload["ifMatch"] as JsonObject)["dependencyIds"] as JsonArray).single()).jsonPrimitive.int)
	}

	@Test
	fun `event preconditions normalize canonical sync strings`() {
		val canonical =
			buildJsonObject {
				put("id", 4)
				put("title", "Planning")
				put("all_day", 1)
				put("at", "{\"day\":29,\"month\":8,\"year\":2026}")
				put("metadata", "{}")
			}
		val prepared =
			prepareOfflineMutation(
				"event.update",
				buildJsonObject { put("id", 4); put("allDay", false); put("at", buildJsonObject { put("year", 2026) }) },
				listOf(canonical),
				emptyList(),
			) { "unused" }
		val base = prepared["ifMatch"] as JsonObject

		assertEquals("true", base["allDay"]!!.jsonPrimitive.content)
		assertEquals(29, (base["at"] as JsonObject)["day"]!!.jsonPrimitive.int)
	}

	@Test
	fun `delete hides an item until Core accepts or the user discards the change`() {
		val canonical = listOf(buildJsonObject { put("id", 4); put("title", "Remove me") })
		val delete = OfflineQueuedMutation("todo.delete", buildJsonObject { put("id", 4) })

		assertTrue(projectOfflineRows("todos", canonical, listOf(delete)).isEmpty())
		assertEquals(canonical, projectOfflineRows("todos", canonical, emptyList()))
	}

	@Test
	fun `acknowledged create stays projected until its canonical row arrives`() {
		val create = buildJsonObject { put("title", "Durable"); put(LOCAL_ENTITY_ID, -9); put(LOCAL_ENTITY_REF, "ref-9") }
		val reference = LocalEntityReference("todos", -9, "ref-9", create, 42)

		val beforePull = projectOfflineRows("todos", emptyList(), emptyList(), listOf(reference)).single()
		assertEquals(42, beforePull["id"]!!.jsonPrimitive.int)
		val canonical = buildJsonObject { put("id", 42); put("title", "Durable") }
		assertEquals(listOf(canonical), projectOfflineRows("todos", listOf(canonical), emptyList(), listOf(reference)))
		assertTrue(projectOfflineRows("todos", emptyList(), emptyList(), listOf(reference.copy(canonicalSeen = true))).isEmpty())
	}

	@Test
	fun `wire payload resolves local record and dependency identities only after their creates are acknowledged`() {
		val payload =
			buildJsonObject {
				put("id", -7)
				put("dependencyIds", buildJsonArray { add(JsonPrimitive(-8)); add(JsonPrimitive(3)) })
			}
		val waiting = resolveOfflineWirePayload("todo.update", payload) { _, _ -> null }
		assertEquals(OfflineWirePayload.Waiting("todos", -7), waiting)

		val ready =
			assertIs<OfflineWirePayload.Ready>(
				resolveOfflineWirePayload("todo.update", payload) { entity, id ->
					when (entity to id) {
						"todos" to -7 -> 70
						"todos" to -8 -> 80
						else -> null
					}
				},
			)
		assertEquals(70, ready.payload["id"]!!.jsonPrimitive.int)
		assertEquals(listOf(80, 3), (ready.payload["dependencyIds"] as JsonArray).map { it.jsonPrimitive.int })
	}

	@Test
	fun `wire create strips Android bookkeeping`() {
		val payload =
			buildJsonObject {
				put("title", "Private")
				put(LOCAL_ENTITY_ID, -11)
				put(LOCAL_ENTITY_REF, "ref-11")
			}
		val ready = assertIs<OfflineWirePayload.Ready>(resolveOfflineWirePayload("todo.create", payload) { _, _ -> null })

		assertEquals(buildJsonObject { put("title", "Private") }, ready.payload)
	}

	@Test
	fun `memory creates receive durable local identities and dependent writes wait for reconciliation`() {
		val prepared =
			prepareOfflineMutation(
				"memory.create",
				buildJsonObject { put("content", "Offline memory") },
				emptyList(),
				emptyList(),
			) { "memory-ref" }
		val localId = prepared[LOCAL_RPC_ENTITY_ID]!!.jsonPrimitive.content
		assertEquals("local-memory-memory-ref", localId)

		val createWire =
			assertIs<OfflineWirePayload.Ready>(
				resolveOfflineWirePayload("memory.create", prepared, remoteIdFor = { _, _ -> null }),
			)
		assertEquals(buildJsonObject { put("content", "Offline memory") }, createWire.payload)

		val update = buildJsonObject { put("id", localId); put("content", "Edited offline") }
		assertEquals(
			OfflineWirePayload.WaitingForRpcEntity("memory", localId),
			resolveOfflineWirePayload("memory.update", update, remoteIdFor = { _, _ -> null }),
		)
		val ready =
			assertIs<OfflineWirePayload.Ready>(
				resolveOfflineWirePayload(
					"memory.update",
					update,
					remoteRpcIdFor = { _, _ -> "remote-memory" },
					remoteIdFor = { _, _ -> null },
				),
			)
		assertEquals("remote-memory", ready.payload["id"]!!.jsonPrimitive.content)
	}

	@Test
	fun `calendar links receive stable local identities and dependent writes wait for reconciliation`() {
		val prepared =
			prepareOfflineMutation(
				"phone.calendar.link",
				buildJsonObject { put("provider_calendar_id", "work"); put("event_id", 7) },
				emptyList(),
				emptyList(),
			) { "link-ref" }
		val localId = prepared[LOCAL_RPC_ENTITY_ID]!!.jsonPrimitive.content
		assertEquals("local-calendar-link-link-ref", localId)
		assertEquals("calendarLink" to localId, rpcLocalReferenceForCreate("phone.calendar.link", prepared))

		val createWire =
			assertIs<OfflineWirePayload.Ready>(
				resolveOfflineWirePayload("phone.calendar.link", prepared, remoteIdFor = { _, _ -> null }),
			)
		assertNull(createWire.payload[LOCAL_RPC_ENTITY_ID])

		val move = buildJsonObject { put("link_id", localId); put("provider_calendar_id", "personal") }
		assertEquals(
			OfflineWirePayload.WaitingForRpcEntity("calendarLink", localId),
			resolveOfflineWirePayload("phone.calendar.move", move, remoteIdFor = { _, _ -> null }),
		)
		val ready =
			assertIs<OfflineWirePayload.Ready>(
				resolveOfflineWirePayload(
					"phone.calendar.move",
					move,
					remoteRpcIdFor = { _, _ -> "remote-link" },
					remoteIdFor = { _, _ -> null },
				),
			)
		assertEquals("remote-link", ready.payload["link_id"]!!.jsonPrimitive.content)

		val localEventLink =
			buildJsonObject {
				put("provider_calendar_id", "work")
				put("event_id", -42)
				put(LOCAL_RPC_ENTITY_ID, "local-calendar-link-event")
			}
		assertEquals(
			OfflineWirePayload.Waiting("events", -42),
			resolveOfflineWirePayload("phone.calendar.link", localEventLink, remoteIdFor = { _, _ -> null }),
		)
		val resolvedEventLink =
			assertIs<OfflineWirePayload.Ready>(
				resolveOfflineWirePayload(
					"phone.calendar.link",
					localEventLink,
					remoteIdFor = { entity, localId -> if (entity == "events" && localId == -42) 84 else null },
				),
			)
		assertEquals(84, resolvedEventLink.payload["event_id"]!!.jsonPrimitive.int)
	}

	@Test
	fun `calendar link lifecycle projects in causal order`() {
		val localId = "local-calendar-link-one"
		val create =
			OfflineQueuedMutation(
				"phone.calendar.link",
				buildJsonObject {
					put("provider_calendar_id", "work")
					put("event_id", 7)
					put(LOCAL_RPC_ENTITY_ID, localId)
				},
			)
		val move = OfflineQueuedMutation("phone.calendar.move", buildJsonObject { put("link_id", localId); put("provider_calendar_id", "personal") })
		val detach = OfflineQueuedMutation("phone.calendar.detach", buildJsonObject { put("link_id", localId) })

		val projected = projectOfflineRows("calendarLinks", emptyList(), listOf(create, move, detach), now = 123).single()
		assertEquals(localId, projected["id"]!!.jsonPrimitive.content)
		assertEquals("7", projected["entity_id"]!!.jsonPrimitive.content)
		assertEquals("personal", projected["provider_calendar_id"]!!.jsonPrimitive.content)
		assertEquals("linked", projected["ownership"]!!.jsonPrimitive.content)
		assertEquals("pending_delete", projected["state"]!!.jsonPrimitive.content)
	}

	@Test
	fun `queued chat stop projects only matching running runs as interrupted`() {
		val canonical =
			listOf(
				buildJsonObject { put("id", "run-a"); put("ref_id", "chat-a"); put("status", "running"); put("updated_at", 10) },
				buildJsonObject { put("id", "run-b"); put("ref_id", "chat-b"); put("status", "running"); put("updated_at", 11) },
				buildJsonObject { put("id", "run-done"); put("ref_id", "chat-a"); put("status", "done"); put("updated_at", 12) },
			)
		val projected =
			projectOfflineRows(
				"runs",
				canonical,
				listOf(OfflineQueuedMutation("chat.stop", buildJsonObject { put("sessionId", "chat-a") })),
				now = 123,
			).associateBy { it["id"]!!.jsonPrimitive.content }

		assertEquals("interrupted", projected.getValue("run-a")["status"]!!.jsonPrimitive.content)
		assertEquals("123", projected.getValue("run-a")["updated_at"]!!.jsonPrimitive.content)
		assertEquals("running", projected.getValue("run-b")["status"]!!.jsonPrimitive.content)
		assertEquals("done", projected.getValue("run-done")["status"]!!.jsonPrimitive.content)
	}

	@Test
	fun `session mutations project rename archive restore and delete`() {
		val original = buildJsonObject { put("id", "chat-1"); put("name", "Before"); put("archived_at", JsonNull) }
		val renamed = OfflineQueuedMutation("session.rename", buildJsonObject { put("sessionId", "chat-1"); put("name", "After") })
		val archived = OfflineQueuedMutation("session.archive", buildJsonObject { put("sessionId", "chat-1"); put("archived", true) })
		val restored = OfflineQueuedMutation("session.archive", buildJsonObject { put("sessionId", "chat-1"); put("archived", false) })

		val projection = projectOfflineRows("sessions", listOf(original), listOf(renamed, archived), now = 123).single()
		assertEquals("After", projection["name"]!!.jsonPrimitive.content)
		assertEquals(123, projection["archived_at"]!!.jsonPrimitive.int)
		assertEquals(JsonNull, projectOfflineRows("sessions", listOf(original), listOf(archived, restored), now = 123).single()["archived_at"])
		assertTrue(
			projectOfflineRows(
				"sessions",
				listOf(original),
				listOf(OfflineQueuedMutation("session.delete", buildJsonObject { put("sessionId", "chat-1") })),
			).isEmpty(),
		)
	}
	@Test
	fun voicePreferencesProjectIndependentlyAndArchiveStopsListening() {
		val first = buildJsonObject { put("id", "first"); put("listening_mode", "wake"); put("tts_enabled", true) }
		val second = buildJsonObject { put("id", "second"); put("listening_mode", "disabled") }
		val enabled = OfflineQueuedMutation("session.voice", buildJsonObject { put("sessionId", "second"); put("listening_mode", "always-on"); put("tts_enabled", true) })
		val rows = projectOfflineRows("sessions", listOf(first, second), listOf(enabled), now = 123).associateBy { it["id"]?.jsonPrimitive?.content }
		assertEquals(JsonPrimitive("wake"), rows["first"]?.get("listening_mode"))
		assertEquals(JsonPrimitive(true), rows["first"]?.get("tts_enabled"))
		assertEquals(JsonPrimitive("always-on"), rows["second"]?.get("listening_mode"))
		assertEquals(JsonPrimitive(true), rows["second"]?.get("tts_enabled"))
		val archived = OfflineQueuedMutation("session.archive", buildJsonObject { put("sessionId", "second"); put("archived", true) })
		val stopped = projectOfflineRows("sessions", listOf(first, second), listOf(enabled, archived), now = 123)
		assertEquals(JsonPrimitive("disabled"), stopped.first { it["id"] == JsonPrimitive("second") }["listening_mode"])
	}

}

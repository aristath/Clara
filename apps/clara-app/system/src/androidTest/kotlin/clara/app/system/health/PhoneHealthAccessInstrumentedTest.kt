package clara.app.system.health

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.payloadObject
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class PhoneHealthAccessInstrumentedTest {
	private lateinit var context: Context
	private lateinit var platform: MutablePermissionSource

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		ClaraBackgroundSync.cancel(context)
		context.deleteDatabase(MirrorDb.NAME)
		PhoneHealthAccess.clear(context)
		SensitivePayloadCodec.clear(context)
		platform = MutablePermissionSource()
	}

	@After
	fun clean() {
		ClaraBackgroundSync.cancel(context)
		context.deleteDatabase(MirrorDb.NAME)
		PhoneHealthAccess.clear(context)
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun granularAuthorityIsEncryptedPublishedAndReducedAfterRevocation() =
		runBlocking {
			val steps = PhoneHealthCatalog.require("steps")
			val weight = PhoneHealthCatalog.require("weight")
			platform.value =
				PhoneHealthPlatformSnapshot(
					availability = PhoneHealthAvailability.AVAILABLE,
					grantedPermissions =
						setOf(
							steps.readPermission,
							weight.writePermission,
							androidx.health.connect.client.permission.HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY,
							androidx.health.connect.client.permission.HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND,
						),
					backgroundReadSupported = true,
					historyReadSupported = true,
				)
			val access = PhoneHealthAccess(context, platform, now = { 1_000 })
			val desired =
				PhoneHealthConfiguration(
					enabled = true,
					readTypes = setOf(steps.id),
					writeTypes = setOf(weight.id),
					historyDays = 365,
					backgroundRead = true,
					retentionDays = 900,
				)

			assertEquals(PhoneHealthChangeResult.QUEUED, access.configure(desired))
			val state = access.state()
			assertEquals(desired.copy(updatedAt = 0), state.desired)
			assertEquals(setOf(steps.id), state.effective.readTypes)
			assertEquals(setOf(weight.id), state.effective.writeTypes)
			assertTrue(state.effective.backgroundRead)
			assertEquals(365, state.effective.historyDays)
			val sealed = context.getSharedPreferences("clara_phone_health_v1", Context.MODE_PRIVATE).getString("sealed_state", null)
			assertTrue(requireNotNull(sealed).startsWith("clara-sealed:v1:"))
			MirrorDb(context).use { db ->
				val pending = db.pendingOutbox().single()
				assertEquals("phone.health.configure", pending.op)
				assertEquals(listOf("steps"), Json.parseToJsonElement(pending.payload).jsonObject.getValue("readTypes").jsonArray.map { it.jsonPrimitive.content })
				val storedPayload =
					db.readableDatabase.rawQuery("SELECT payload FROM outbox WHERE idem_key = ?", arrayOf(pending.idemKey)).use { cursor ->
						assertTrue(cursor.moveToFirst())
						cursor.getString(0)
					}
				assertTrue(storedPayload.startsWith("clara-sealed:v1:"))
				assertFalse(storedPayload.contains("steps"))
			}

			platform.value = platform.value.copy(grantedPermissions = setOf(weight.writePermission))
			MirrorDb(context).use { db ->
				assertEquals(PhoneHealthChangeResult.QUEUED, access.reconcile(db))
				val reduced = db.pendingOutbox().single()
				assertTrue(Json.parseToJsonElement(reduced.payload).jsonObject.getValue("readTypes").jsonArray.isEmpty())
			}
			assertFalse(access.state().effective.backgroundRead)
		}

	@Test
	fun initialHistoryIsBatchedAndIncrementalDeletionsRemainTypeQualified() =
		runBlocking {
			val steps = PhoneHealthCatalog.require("steps")
			platform.value =
				PhoneHealthPlatformSnapshot(
					PhoneHealthAvailability.AVAILABLE,
					grantedPermissions = setOf(steps.readPermission),
				)
			val clock = MutableClock(1_800_000_000_000)
			val access = PhoneHealthAccess(context, platform, clock::now)
			assertEquals(
				PhoneHealthChangeResult.QUEUED,
				access.configure(
					PhoneHealthConfiguration(
						enabled = true,
						readTypes = setOf(steps.id),
						historyDays = 7,
						retentionDays = 365,
					),
				),
			)
			MirrorDb(context).use { db ->
				val config = db.pendingOutbox().single()
				db.outboxAcked(config.idemKey)
				access.markSynced(config.op, config.idemKey, clock.now())
			}
			val source =
				FakeRecordSource(
					initial = (1..51).map { stepRecord("step-$it", clock.now() - it * 1_000L, clock.now()) },
					initialToken = "token-1",
				)
			val ids = ArrayDeque((1..10).map { "00000000-0000-4000-8000-${it.toString().padStart(12, '0')}" })
			val collector = PhoneHealthCollector(context, access, source, clock::now) { ids.removeFirst() }

			MirrorDb(context).use { db ->
				val initial = collector.collect(db)
				assertEquals(51, initial.upserts)
				assertEquals(2, initial.batches)
				val batches = db.pendingOutbox().filter { it.op == "phone.health.batch" }
				assertEquals(listOf(50, 1), batches.map { Json.parseToJsonElement(it.payload).jsonObject.getValue("changes").jsonArray.size })
				batches.forEach { db.outboxAcked(it.idemKey) }

				source.incremental =
					ArrayDeque(
						listOf(
							PhoneHealthChangePage(
								changes = listOf(PhoneHealthSourceChange.Delete("step-4")),
								nextChangesToken = "token-2",
								hasMore = false,
								tokenExpired = false,
							),
						),
					)
				clock.value += 1_000
				val incremental = collector.collect(db)
				assertEquals(1, incremental.deletions)
				val change =
					Json.parseToJsonElement(db.pendingOutbox().single().payload)
						.jsonObject.getValue("changes").jsonArray.single().jsonObject
				assertEquals("delete", change.getValue("kind").jsonPrimitive.content)
				assertEquals("steps", change.getValue("recordType").jsonPrimitive.content)
				assertEquals("step-4", change.getValue("recordId").jsonPrimitive.content)
				assertEquals(MirrorDb.AutomationEventQueueStats(), db.automationEventQueueStats())
				db.pendingOutbox().filter { it.op == "phone.health.batch" }.forEach { db.outboxAcked(it.idemKey) }

				source.incremental =
					ArrayDeque(
						listOf(
							PhoneHealthChangePage(
								changes = listOf(PhoneHealthSourceChange.Upsert(stepRecord("step-4", clock.now() - 4_000, clock.now() + 1_000))),
								nextChangesToken = "token-3",
								hasMore = false,
								tokenExpired = false,
							),
						),
					)
				clock.value += 1_000
				assertEquals(1, collector.collect(db).upserts)
				assertEquals(MirrorDb.AutomationEventQueueStats(queued = 1), db.automationEventQueueStats())
				db.flushAutomationEventBatches(clock.now() + 1)
				val automation = db.outboxForOperations(setOf("automation.event.batch")).single().payloadObject()["events"]!!.jsonArray.single().jsonObject
				assertEquals("health", automation["kind"]?.jsonPrimitive?.content)
				assertEquals("created", automation["payload"]?.jsonObject?.get("event")?.jsonPrimitive?.content)
				assertEquals("steps", automation["payload"]?.jsonObject?.get("recordType")?.jsonPrimitive?.content)
			}
		assertEquals("token-3", access.changeToken("steps"))
	}

	@Test
	fun backgroundCollectionDoesNothingWithoutTheEffectiveBackgroundGrant() =
		runBlocking {
			val steps = PhoneHealthCatalog.require("steps")
			platform.value =
				PhoneHealthPlatformSnapshot(
					PhoneHealthAvailability.AVAILABLE,
					grantedPermissions = setOf(steps.readPermission),
					backgroundReadSupported = true,
				)
			val access = PhoneHealthAccess(context, platform, now = { 1_800_000_000_000 })
			access.configure(
				PhoneHealthConfiguration(
					enabled = true,
					readTypes = setOf(steps.id),
					backgroundRead = true,
				),
			)
			val source = FakeRecordSource(emptyList(), "token")
			val report = MirrorDb(context).use { PhoneHealthCollector(context, access, source).collect(it, background = true) }

			assertEquals(PhoneHealthSyncReport(), report)
			assertEquals(0, source.calls)
			assertFalse(access.state().effective.backgroundRead)
		}

	@Test
	fun revocationAndCoreDeletionRemainAvailableWhenHealthConnectGoesOffline() =
		runBlocking {
			val steps = PhoneHealthCatalog.require("steps")
			val weight = PhoneHealthCatalog.require("weight")
			platform.value =
				PhoneHealthPlatformSnapshot(
					PhoneHealthAvailability.AVAILABLE,
					grantedPermissions = setOf(steps.readPermission, weight.readPermission),
				)
			val access = PhoneHealthAccess(context, platform, now = { 1_800_000_000_000 })
			assertEquals(
				PhoneHealthChangeResult.QUEUED,
				access.configure(
					PhoneHealthConfiguration(enabled = true, readTypes = setOf(steps.id, weight.id)),
				),
			)
			MirrorDb(context).use { db -> db.pendingOutbox().forEach { db.outboxAcked(it.idemKey) } }
			platform.value = PhoneHealthPlatformSnapshot(PhoneHealthAvailability.UNAVAILABLE)

			assertEquals(PhoneHealthChangeResult.QUEUED, access.removeTypesAndDeleteData(setOf(weight.id)))
			assertEquals(setOf(steps.id), access.state().desired.readTypes)
			assertTrue(access.state().effective.readTypes.isEmpty())
			MirrorDb(context).use { db ->
				assertEquals(
					setOf("phone.health.configure", "phone.health.purge"),
					db.pendingOutbox().map { it.op }.toSet(),
				)
			}
		}

	@Test
	fun disableAndRetainedDataDeletionRemainDistinctAndAvailableOffline() =
		runBlocking {
			val steps = PhoneHealthCatalog.require("steps")
			platform.value =
				PhoneHealthPlatformSnapshot(
					PhoneHealthAvailability.AVAILABLE,
					grantedPermissions = setOf(steps.readPermission),
				)
			val access = PhoneHealthAccess(context, platform, now = { 1_800_000_000_000 })
			access.configure(PhoneHealthConfiguration(enabled = true, readTypes = setOf(steps.id), retentionDays = 90))
			MirrorDb(context).use { db -> db.pendingOutbox().forEach { db.outboxAcked(it.idemKey) } }

			assertEquals(PhoneHealthChangeResult.QUEUED, access.deleteRetainedData(setOf(steps.id)))
			assertEquals(setOf(steps.id), access.state().desired.readTypes)
			MirrorDb(context).use { db ->
				val purge = db.pendingOutbox().single()
				assertEquals("phone.health.purge", purge.op)
				assertEquals("types", Json.parseToJsonElement(purge.payload).jsonObject.getValue("scope").jsonPrimitive.content)
				db.outboxAcked(purge.idemKey)
			}

			platform.value = PhoneHealthPlatformSnapshot(PhoneHealthAvailability.UNAVAILABLE)
			assertEquals(PhoneHealthChangeResult.QUEUED, access.disable())
			assertFalse(access.state().desired.enabled)
			assertTrue(access.state().desired.readTypes.isEmpty())
			MirrorDb(context).use { db -> assertEquals("phone.health.configure", db.pendingOutbox().single().op) }
		}

	@Test
	fun previewReadsOnlyGrantedTypesAndKeepsFailuresTypeQualified() =
		runBlocking {
			val steps = PhoneHealthCatalog.require("steps")
			val weight = PhoneHealthCatalog.require("weight")
			val heartRate = PhoneHealthCatalog.require("heart_rate")
			val requested = mutableListOf<String>()
			val preview =
				PhoneHealthPreviewReader(
					context = context,
					stateSource = {
						PhoneHealthAccessState(
							availability = PhoneHealthAvailability.AVAILABLE,
							desired = PhoneHealthConfiguration(),
							effective = PhoneHealthConfiguration(),
							typeGrants =
								PhoneHealthCatalog.records.associate { definition ->
									definition.id to PhoneHealthTypeGrant(read = definition.id != weight.id, write = false)
								},
							backgroundReadSupported = true,
							historyReadSupported = true,
							backgroundReadGranted = false,
							historyReadGranted = false,
							pendingChanges = 0,
							failedChanges = 0,
							lastCollectedAt = null,
							lastSyncedAt = null,
							error = null,
						)
					},
					source =
						PhoneHealthPreviewSource { definition, start, end, observedAt ->
							requested += definition.id
							assertEquals(30L * 86_400, end.epochSecond - start.epochSecond)
							if (definition == heartRate) throw SecurityException("revoked")
							buildJsonObject {
								put("recordType", definition.id)
								put("dataOriginPackage", "health.source")
								put("time", observedAt - 1_000)
								put("values", buildJsonObject { put("count", 42) })
							}
						},
					now = { 1_800_000_000_000 },
				)

			val report = preview.preview(setOf(steps.id, weight.id, heartRate.id), 90)

			assertEquals(setOf(steps.id, heartRate.id), requested.toSet())
			assertEquals(setOf(weight.id), report.unavailableTypes)
			assertEquals(setOf(heartRate.id), report.errors.keys)
			assertEquals(listOf(steps.id), report.items.map { it.recordType })
			assertEquals("health.source", report.items.single().dataOriginPackage)
		}

	private class MutablePermissionSource : PhoneHealthPermissionSource {
		var value = PhoneHealthPlatformSnapshot(PhoneHealthAvailability.UNAVAILABLE)

		override suspend fun snapshot(): PhoneHealthPlatformSnapshot = value
	}

	private class MutableClock(
		var value: Long,
	) {
		fun now(): Long = value
	}

	private class FakeRecordSource(
		private val initial: List<JsonObject>,
		private val initialToken: String,
	) : PhoneHealthRecordSource {
		var incremental = ArrayDeque<PhoneHealthChangePage>()
		var calls = 0

		override suspend fun changesToken(definition: PhoneHealthRecordDefinition): String {
			calls++
			return initialToken
		}

		override suspend fun readRecords(
			definition: PhoneHealthRecordDefinition,
			start: Instant,
			end: Instant,
			pageToken: String?,
			observedAt: Long,
		): PhoneHealthRecordPage {
			calls++
			return PhoneHealthRecordPage(initial, null)
		}

		override suspend fun changes(
			definition: PhoneHealthRecordDefinition,
			token: String,
			observedAt: Long,
		): PhoneHealthChangePage {
			calls++
			return incremental.removeFirst()
		}
	}

	private fun stepRecord(
		id: String,
		start: Long,
		observedAt: Long,
	): JsonObject =
		buildJsonObject {
			put("schemaVersion", 1)
			put("recordId", id)
			put("recordType", "steps")
			put("dataOriginPackage", "org.example.watch")
			put("clientRecordId", kotlinx.serialization.json.JsonNull)
			put("clientRecordVersion", 0)
			put("recordingMethod", 2)
			put("lastModifiedAt", observedAt)
			put("observedAt", observedAt)
			put("startTime", start)
			put("endTime", start + 500)
			put("startZoneOffsetSeconds", 7_200)
			put("endZoneOffsetSeconds", 7_200)
			put("values", buildJsonObject { put("count", 10) })
		}
}

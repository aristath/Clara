package clara.app.system.health

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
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
			}
		assertEquals("token-2", access.changeToken("steps"))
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

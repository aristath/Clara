package clara.app.healthfixture

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.time.ZoneOffset

/** A separate Android data origin used only by scripts/test-live-health-connect.sh. */
@RunWith(AndroidJUnit4::class)
class HealthFixtureInstrumentedTest {
	@Test
	fun manageDisposableStepsRecord() =
		runBlocking {
			val arguments = InstrumentationRegistry.getArguments()
			val action = arguments.getString(ARG_ACTION)
			val clientRecordId = arguments.getString(ARG_CLIENT_RECORD_ID)
			assumeTrue("Run through scripts/test-live-health-connect.sh", action in setOf("insert", "delete") && !clientRecordId.isNullOrBlank())
			val context = ApplicationProvider.getApplicationContext<Context>()
			val client = HealthConnectClient.getOrCreate(context)
			val sentinel = requireNotNull(clientRecordId)
			client.deleteRecords(StepsRecord::class, emptyList(), listOf(sentinel))
			if (action == "delete") return@runBlocking

			val endMillis = arguments.getString(ARG_END_MILLIS)?.toLongOrNull() ?: error("endMillis is required")
			val count = arguments.getString(ARG_COUNT)?.toLongOrNull() ?: error("count is required")
			require(endMillis > 60_000 && count in 1..1_000_000)
			val end = Instant.ofEpochMilli(endMillis)
			val start = end.minusSeconds(60)
			val response =
				client.insertRecords(
					listOf(
						StepsRecord(
							startTime = start,
							startZoneOffset = ZoneOffset.UTC,
							endTime = end,
							endZoneOffset = ZoneOffset.UTC,
							count = count,
							metadata = Metadata.manualEntry(clientRecordId = sentinel, clientRecordVersion = 1),
						),
					),
				)
			assertEquals(1, response.recordIdsList.size)
			assertTrue(response.recordIdsList.single().isNotBlank())
			val stored =
				client.readRecords(
					ReadRecordsRequest(
						recordType = StepsRecord::class,
						timeRangeFilter = TimeRangeFilter.between(start.minusSeconds(1), end.plusSeconds(1)),
					),
				).records.single { it.metadata.clientRecordId == sentinel }
			assertEquals(count, stored.count)
			assertEquals(context.packageName, stored.metadata.dataOrigin.packageName)
		}

	private companion object {
		const val ARG_ACTION = "fixtureAction"
		const val ARG_CLIENT_RECORD_ID = "clientRecordId"
		const val ARG_END_MILLIS = "endMillis"
		const val ARG_COUNT = "count"
	}
}

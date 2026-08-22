package clara.pipe.core

import clara.pipe.core.canonical.canonicalJsonLoose
import clara.pipe.core.canonical.toCValue
import clara.pipe.core.changelog.MemoryStore
import clara.pipe.core.changelog.Tombstone
import clara.pipe.core.changelog.computeChangelog
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Sync changelog scenarios — the same sync.json the TS runner executes.
 * Each case builds an in-memory reference store from the fixture, then runs
 * every step: the byte-for-byte pins are the canonical form + batchSha256 of
 * the computed entities, plus per-entity expectations (added rows, deleted
 * ids, cursors, versions, snapshots).
 */
class SyncVectorsTest {
	private val json = Json { ignoreUnknownKeys = true }

	private fun vectorsDir(): File {
		System.getProperty("clara.vectors.dir")?.let { return File(it) }
		var probe: File? = File(".").absoluteFile
		while (probe != null) {
			val candidate = File(probe, "packages/clara-pipe/vectors")
			if (candidate.isDirectory) return candidate
			probe = probe.parentFile
		}
		throw AssertionError("vectors dir not found (set CLARA_VECTORS_DIR)")
	}

	private fun buildStore(fixture: JsonObject): MemoryStore {
		val store = MemoryStore()
		val logFixture = fixture["log"]!!.jsonObject
		val messages = logFixture["messages"]?.jsonArray ?: JsonArray(emptyList())
		store.log["messages"] =
			messages
				.map { it.jsonObject }
				.associateBy { r -> (r["id"] ?: r["rowid"])!!.jsonPrimitive.content.toLong() }
				.toMutableMap()
		val runs = logFixture["runs"]?.jsonArray ?: JsonArray(emptyList())
		store.log["runs"] =
			runs
				.map { it.jsonObject }
				.associateBy { r -> r["rowid"]!!.jsonPrimitive.content.toLong() }
				.toMutableMap()
		for ((entity, rows) in fixture["state"]!!.jsonObject) {
			store.state[entity] = rows.jsonArray.map { it.jsonObject }.toMutableList()
		}
		val tombFixture = fixture["tombstones"]!!.jsonObject
		for (entity in listOf("messages", "runs")) {
			val list = tombFixture[entity]?.jsonArray ?: continue
			store.tombstones[entity] =
				list
					.mapIndexed { i, t ->
						Tombstone(
							seq = (i + 1).toLong(),
							id =
								t.jsonObject["id"]!!
									.jsonPrimitive.content
									.toLong(),
						)
					}.toMutableList()
		}
		return store
	}

	@Test
	fun `sync scenarios match the vectors byte for byte`() {
		val cases = json.parseToJsonElement(File(vectorsDir(), "sync.json").readText()).jsonArray
		assertTrue(cases.isNotEmpty())
		for (case in cases) {
			val v = case.jsonObject
			val name = v["name"]!!.jsonPrimitive.content
			val store = buildStore(v["store"]!!.jsonObject)
			for ((stepIndex, stepElement) in v["steps"]!!.jsonArray.withIndex()) {
				val step = stepElement.jsonObject
				val res = computeChangelog(store, step["cursors"]!!.jsonObject, step["batchCap"]!!.jsonPrimitive.content.toInt())
				val expect = step["expect"]!!.jsonObject

				// The byte-for-byte pins.
				val canonical =
					clara.pipe.core.canonical
						.canonicalJsonLoose(toCValue(res.entities))
				assertEquals(expect["canonical"]!!.jsonPrimitive.content, canonical, "$name step $stepIndex: canonical")
				assertEquals(expect["batchSha256"]!!.jsonPrimitive.content, res.batchSha256, "$name step $stepIndex: batchSha256")
				assertEquals(expect["truncated"]!!.jsonPrimitive.boolean!!, res.truncated, "$name step $stepIndex: truncated")

				// Per-entity expectations.
				for ((entity, expectElement) in expect) {
					if (entity in setOf("truncated", "canonical", "batchSha256")) continue
					val delta = res.entities[entity]?.jsonObject ?: error("$name step $stepIndex: $entity missing")
					val e = expectElement.jsonObject
					if (delta["kind"]!!.jsonPrimitive.content == "log") {
						val added = delta["added"]!!.jsonArray
						assertEquals(
							e["addedIds"]!!.jsonArray.toList(),
							added
								.map {
									it.jsonObject["id"] ?: it.jsonObject["rowid"]
								}.toList(),
							"$name step $stepIndex: $entity addedIds",
						)
						assertEquals(e["added"]!!.jsonArray, added, "$name step $stepIndex: $entity added rows")
						assertEquals(e["deleted"]!!.jsonArray, delta["deleted"]!!.jsonArray, "$name step $stepIndex: $entity deleted")
						assertEquals(e["cursor"]!!.jsonObject, delta["cursor"]!!.jsonObject, "$name step $stepIndex: $entity cursor")
					} else {
						assertEquals(e["version"]!!.jsonPrimitive.content, delta["version"]!!.jsonPrimitive.content, "$name step $stepIndex: $entity version")
						val actualSnapshot = delta["snapshot"]
						val expectedSnapshot = e["snapshot"]
						if (expectedSnapshot == null) {
							assertEquals(null, actualSnapshot, "$name step $stepIndex: $entity snapshot should be absent")
						} else {
							assertEquals(expectedSnapshot.jsonArray, actualSnapshot?.jsonArray, "$name step $stepIndex: $entity snapshot")
						}
					}
				}
			}
		}
	}
}

package clara.app.system.automation

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AutomationModelsTest {
	@Test
	fun `parses the exact Core connectivity rule snapshot`() {
		val parsed =
			parseAutomationRule(
				json(
					"""{"id":"d49b3f78-8d4b-4add-a012-ffc2686e19a9","name":"Android Clara automation d49b3f78","enabled":true,"scope":"device","trigger":{"kind":"connectivity","state":"online","networkTypes":["wifi"]},"action":{"kind":"record"},"authority":"observation","cooldown_ms":0,"retention_days":1,"created_by":"user:ari:android:39c1f171322a1eec","created_at":1787968609543,"updated_at":1787968609543,"revision":1,"archived_at":null,"last_fired_at":null,"local_execution":null}""",
				),
			) ?: error("expected Core rule snapshot to parse")

		assertEquals("d49b3f78-8d4b-4add-a012-ffc2686e19a9", parsed.id)
		assertEquals(AutomationTriggerKind.CONNECTIVITY, parsed.trigger.kind)
		assertEquals(AutomationActionKind.RECORD, parsed.action.kind)
	}

	@Test
	fun `parses and orders complete rules without exposing device keys`() {
		val rules =
			parseAutomationRules(
				listOf(
					json(rule(id = "10000000-0000-4000-8000-000000000001", name = "Zeta", archivedAt = 10)),
					json(rule(id = "10000000-0000-4000-8000-000000000002", name = "beta")),
					json(rule(id = "10000000-0000-4000-8000-000000000003", name = "Alpha", scope = "device")),
				),
			)

		assertEquals(listOf("Alpha", "beta", "Zeta"), rules.map(AutomationRule::name))
		assertEquals(AutomationScope.DEVICE, rules.first().scope)
		assertEquals(AutomationTriggerKind.CHARGING, rules.first().trigger.kind)
		assertEquals(AutomationActionKind.NOTIFY, rules.first().action.kind)
		assertFalse(rules.first().archived)
		assertTrue(rules.last().archived)
	}

	@Test
	fun `parses the exact mirrored local execution grant`() {
		val parsed =
			parseAutomationRule(
				json(
					rule(
						localExecution =
							"""{"grant_id":"30000000-0000-4000-8000-000000000001","rule_revision":7,"rule_digest":"${"a".repeat(64)}","issued_at":1234}""",
					),
				),
			) ?: error("expected rule")

		assertEquals("30000000-0000-4000-8000-000000000001", parsed.localExecution?.id)
		assertEquals(7, parsed.localExecution?.ruleRevision)
		assertEquals("a".repeat(64), parsed.localExecution?.ruleDigest)
		assertEquals(1234, parsed.localExecution?.issuedAt)
	}

	@Test
	fun `parses every trigger action authority and run status wire value`() {
		for (trigger in AutomationTriggerKind.entries) {
			val parsed = parseAutomationRule(json(rule(triggerKind = trigger.wireValue)))
			assertEquals(trigger, parsed?.trigger?.kind)
		}
		for (action in AutomationActionKind.entries) {
			val parsed = parseAutomationRule(json(rule(action = actionJson(action))))
			assertEquals(action, parsed?.action?.kind)
		}
		for (authority in AutomationAuthority.entries) {
			val parsed = parseAutomationRule(json(rule(authority = authority.wireValue)))
			assertEquals(authority, parsed?.authority)
		}
		for (status in AutomationRunStatus.entries) {
			val parsed = parseAutomationRun(json(run(status.wireValue, completedAt = if (status.isTerminal()) 20 else null)))
			assertEquals(status, parsed?.status)
			assertEquals(status.isTerminal(), parsed?.terminal)
		}
	}

	@Test
	fun `restores normalized phone actions to the editable request contract`() {
		val parsed =
			parseAutomationRule(
				json(
					rule(
						action =
							"""{"kind":"phone_command","commandKind":"volume_adjust","payload":{"stream":"media","action":"set","level_percent":35}}""",
					),
				),
			) ?: error("expected rule")

		val mutation = parsed.action.mutationValue()
		assertEquals("phone_command", mutation["kind"]?.jsonPrimitive?.content)
		val request = mutation["request"]?.jsonObject ?: error("expected request")
		assertEquals("volume_adjust", request["kind"]?.jsonPrimitive?.content)
		assertEquals(35, request["levelPercent"]?.jsonPrimitive?.content?.toInt())
		assertNull(request["level_percent"])
	}

	@Test
	fun `restores nested normalized command payloads recursively`() {
		val parsed =
			parseAutomationRule(
				json(
					rule(
						action =
							"""{"kind":"phone_command","commandKind":"accessibility_workflow","payload":{"user_request":"Open settings","allowed_packages":["com.android.settings"],"steps":[{"id":"one","package_name":"com.android.settings","global_action":"home"}]}}""",
					),
				),
			) ?: error("expected rule")

		val request = parsed.action.mutationValue()["request"]?.jsonObject ?: error("expected request")
		assertEquals("Open settings", request["userRequest"]?.jsonPrimitive?.content)
		assertTrue("allowedPackages" in request)
		val step = request["steps"]?.jsonArray?.first()?.jsonObject ?: error("expected step")
		assertEquals("com.android.settings", step["packageName"]?.jsonPrimitive?.content)
		assertEquals("home", step["globalAction"]?.jsonPrimitive?.content)
	}

	@Test
	fun `identifies approval and cancellation states precisely`() {
		val prepared = parseAutomationRun(json(run("prepared"))) ?: error("expected run")
		val confirming = parseAutomationRun(json(run("pending_confirmation"))) ?: error("expected run")
		val executing = parseAutomationRun(json(run("pending_execution"))) ?: error("expected run")
		assertTrue(prepared.requiresDecision)
		assertTrue(confirming.requiresDecision)
		assertTrue(executing.cancellable)
		assertFalse(executing.requiresDecision)
	}

	@Test
	fun `drops malformed identifiers enums bounds and nested objects`() {
		assertNull(parseAutomationRule(json(rule()).let { JsonObject(it + ("id" to Json.parseToJsonElement("\"bad\""))) }))
		assertNull(parseAutomationRule(json(rule()).let { JsonObject(it + ("scope" to Json.parseToJsonElement("\"other\""))) }))
		assertNull(parseAutomationRule(json(rule()).let { JsonObject(it + ("retention_days" to Json.parseToJsonElement("0"))) }))
		assertNull(parseAutomationRule(json(rule()).let { JsonObject(it + ("trigger" to Json.parseToJsonElement("[]"))) }))
		assertNull(parseAutomationRule(json(rule(localExecution = """{"grant_id":"bad"}"""))))
		assertNull(
			parseAutomationRule(
				json(
					rule(
						localExecution =
							"""{"grant_id":"30000000-0000-4000-8000-000000000001","rule_revision":6,"rule_digest":"${"a".repeat(64)}","issued_at":1234}""",
					),
				),
			),
		)
		assertNull(parseAutomationRun(json(run("not_a_status"))))
	}

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value).jsonObject

	private fun rule(
		id: String = "10000000-0000-4000-8000-000000000003",
		name: String = "Alpha",
		scope: String = "global",
		triggerKind: String = "charging",
		action: String = actionJson(AutomationActionKind.NOTIFY),
		authority: String = "confirmation",
		archivedAt: Long? = null,
		localExecution: String = "null",
	): String =
		"""{"id":"$id","name":"$name","enabled":true,"scope":"$scope","trigger":{"kind":"$triggerKind"},"action":$action,"authority":"$authority","cooldown_ms":0,"retention_days":90,"created_by":"user:ari:android:abc","created_at":1,"updated_at":2,"revision":7,"archived_at":${archivedAt ?: "null"},"last_fired_at":null,"local_execution":$localExecution}"""

	private fun actionJson(kind: AutomationActionKind): String =
		when (kind) {
			AutomationActionKind.RECORD -> """{"kind":"record"}"""
			AutomationActionKind.NOTIFY -> """{"kind":"notify","title":"Ready","body":"Done"}"""
			AutomationActionKind.TODO_CREATE -> """{"kind":"todo_create","title":"Review"}"""
			AutomationActionKind.ASK_CLARA -> """{"kind":"ask_clara","prompt":"Summarize"}"""
			AutomationActionKind.PHONE_COMMAND ->
				"""{"kind":"phone_command","commandKind":"media_control","payload":{"action":"pause"}}"""
		}

	private fun run(
		status: String,
		completedAt: Long? = null,
	): String =
		"""{"id":"20000000-0000-4000-8000-000000000001","rule_id":"10000000-0000-4000-8000-000000000003","rule_name":"Alpha","rule_revision":1,"scope":"device","trigger_event_id":"event-1","trigger_kind":"charging","trigger_payload":{"state":"connected"},"action":{"kind":"notify","title":"Ready","body":"Done"},"authority":"confirmation","status":"$status","created_at":10,"completed_at":${completedAt ?: "null"},"result":null,"error":null}"""

	private fun AutomationRunStatus.isTerminal(): Boolean =
		this in
			setOf(
				AutomationRunStatus.OBSERVED,
				AutomationRunStatus.RECOMMENDED,
				AutomationRunStatus.EXECUTED,
				AutomationRunStatus.DENIED,
				AutomationRunStatus.SKIPPED,
				AutomationRunStatus.FAILED,
				AutomationRunStatus.CANCELLED,
			)
}

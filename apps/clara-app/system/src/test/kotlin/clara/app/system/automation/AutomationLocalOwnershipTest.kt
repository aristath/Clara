package clara.app.system.automation

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AutomationLocalOwnershipTest {
	@Test
	fun `claims only exact eligible execution rules`() {
		val eligible = rule()
		val plan =
			planAutomationLocalOwnership(
				listOf(
					eligible,
					rule(id = id(2), scope = AutomationScope.GLOBAL),
					rule(id = id(3), authority = AutomationAuthority.CONFIRMATION),
					rule(id = id(4), trigger = trigger("clara")),
					rule(id = id(5), trigger = trigger("todo", """{"event":"completed"}""")),
					rule(id = id(6), trigger = trigger("calendar", """{"event":"updated"}""")),
					rule(id = id(7), action = phoneAction("clipboard_read")),
					rule(id = id(8), action = phoneAction("alarm_set")),
					rule(id = id(9), action = phoneAction("timer_start")),
				),
				emptyList(),
			)

		assertEquals(listOf(eligible.id), plan.claims.map(AutomationRule::id))
		assertTrue(plan.releases.isEmpty())
		assertTrue(plan.discardIdemKeys.isEmpty())
	}

	@Test
	fun `an exact pending claim suppresses duplication while obsolete claims are replaced`() {
		val current = rule(revision = 8)
		val exact = pendingClaim("exact", current.id, 8)
		val stale = pendingClaim("stale", current.id, 7)
		val missing = pendingClaim("missing", id(9), 1)

		val plan = planAutomationLocalOwnership(listOf(current), listOf(exact, stale, missing))

		assertTrue(plan.claims.isEmpty())
		assertEquals(listOf("stale", "missing"), plan.discardIdemKeys)
	}

	@Test
	fun `a mirrored grant is the only local execution authority`() {
		val grant = AutomationLocalGrant(id(20), 7, "a".repeat(64), 100)
		val granted = rule(localExecution = grant)

		val plan = planAutomationLocalOwnership(listOf(granted), emptyList())

		assertTrue(granted.isLocallyExecutable())
		assertTrue(plan.claims.isEmpty())
		assertTrue(plan.releases.isEmpty())
		assertFalse(plan.changed)
	}

	@Test
	fun `releases a mirrored grant when Android policy no longer permits local execution`() {
		val grant = AutomationLocalGrant(id(20), 7, "a".repeat(64), 100)
		val unsafe = rule(action = phoneAction("clipboard_read"), localExecution = grant)
		val staleRelease = pendingRelease("old", unsafe.id, id(21))

		val first = planAutomationLocalOwnership(listOf(unsafe), listOf(staleRelease))
		assertEquals(listOf("old"), first.discardIdemKeys)
		assertEquals(listOf(AutomationLocalRelease(unsafe.id, grant.id)), first.releases)

		val exactRelease = pendingRelease("exact", unsafe.id, grant.id)
		val second = planAutomationLocalOwnership(listOf(unsafe), listOf(exactRelease))
		assertTrue(second.releases.isEmpty())
		assertTrue(second.discardIdemKeys.isEmpty())
	}

	private fun rule(
		id: String = id(1),
		revision: Long = 7,
		scope: AutomationScope = AutomationScope.DEVICE,
		trigger: AutomationTrigger = trigger("charging", """{"state":"connected"}"""),
		action: AutomationAction = notifyAction(),
		authority: AutomationAuthority = AutomationAuthority.EXECUTION,
		localExecution: AutomationLocalGrant? = null,
	): AutomationRule =
		AutomationRule(
			id = id,
			name = "Local rule",
			enabled = true,
			scope = scope,
			trigger = trigger,
			action = action,
			authority = authority,
			cooldownMs = 0,
			retentionDays = 90,
			createdBy = "user:user-1",
			createdAt = 1,
			updatedAt = 2,
			revision = revision,
			archivedAt = null,
			lastFiredAt = null,
			localExecution = localExecution,
		)

	private fun trigger(
		kind: String,
		extra: String = "{}",
	): AutomationTrigger {
		val value = Json.parseToJsonElement(extra) as JsonObject
		val enum = AutomationTriggerKind.entries.first { it.wireValue == kind }
		return AutomationTrigger(enum, JsonObject(value + ("kind" to kotlinx.serialization.json.JsonPrimitive(kind))))
	}

	private fun notifyAction(): AutomationAction =
		AutomationAction(
			AutomationActionKind.NOTIFY,
			Json.parseToJsonElement("""{"kind":"notify","title":"Ready","body":"Done"}""") as JsonObject,
		)

	private fun phoneAction(kind: String): AutomationAction =
		AutomationAction(
			AutomationActionKind.PHONE_COMMAND,
			Json.parseToJsonElement("""{"kind":"phone_command","commandKind":"$kind","payload":{}}""") as JsonObject,
		)

	private fun pendingClaim(
		idemKey: String,
		ruleId: String,
		revision: Long,
	): AutomationLocalPendingChange =
		AutomationLocalPendingChange(
			idemKey,
			AutomationRepository.OP_LOCAL_CLAIM,
			buildJsonObject {
				put("id", ruleId)
				put("expected_revision", revision)
			},
		)

	private fun pendingRelease(
		idemKey: String,
		ruleId: String,
		grantId: String,
	): AutomationLocalPendingChange =
		AutomationLocalPendingChange(
			idemKey,
			AutomationRepository.OP_LOCAL_RELEASE,
			buildJsonObject {
				put("id", ruleId)
				put("grant_id", grantId)
			},
		)

	private fun id(value: Int): String = "10000000-0000-4000-8000-${value.toString().padStart(12, '0')}"
}

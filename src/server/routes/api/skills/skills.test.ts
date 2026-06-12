import { describe, expect, it, vi, beforeEach } from "vitest"

const listSkillRecordsMock = vi.hoisted(() => vi.fn())
const saveSkillMock = vi.hoisted(() => vi.fn())
const uniqueSkillIdMock = vi.hoisted(() => vi.fn())
const sanitizeSkillIdMock = vi.hoisted(() => vi.fn((id: string) => id))
const deleteSkillMock = vi.hoisted(() => vi.fn())
const resetSkillOverlayMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/instructions/skills", () => ({
	listSkillRecords: listSkillRecordsMock,
	saveSkill: saveSkillMock,
	uniqueSkillId: uniqueSkillIdMock,
	sanitizeSkillId: sanitizeSkillIdMock,
	deleteSkill: deleteSkillMock,
	resetSkillOverlay: resetSkillOverlayMock,
}))

const createRoute = await import("./route")
const itemRoute = await import("./[id]/route")

beforeEach(() => {
	listSkillRecordsMock.mockReset()
	saveSkillMock.mockReset()
	uniqueSkillIdMock.mockReset()
	sanitizeSkillIdMock.mockClear()
	deleteSkillMock.mockReset()
	resetSkillOverlayMock.mockReset()

	listSkillRecordsMock.mockResolvedValue([])
	saveSkillMock.mockResolvedValue({ id: "skill", name: "Skill", description: "", content: "Body" })
	uniqueSkillIdMock.mockReturnValue("skill")
})

function request(body: unknown): Request {
	return new Request("http://test/api/skills", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

describe("skills API", () => {
	it("rejects non-string create fields instead of stringifying them", async () => {
		await expect(
			createRoute.POST({
				request: request({ name: { bad: true } }),
			} as unknown as Parameters<typeof createRoute.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(saveSkillMock).not.toHaveBeenCalled()
	})

	it("rejects non-boolean disabled values on update", async () => {
		await expect(
			itemRoute.PUT({
				params: { id: "skill" },
				request: request({ name: "Skill", description: "", content: "Body", disabled: "yes" }),
			} as unknown as Parameters<typeof itemRoute.PUT>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(saveSkillMock).not.toHaveBeenCalled()
	})
})

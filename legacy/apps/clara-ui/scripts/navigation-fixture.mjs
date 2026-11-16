import assert from "node:assert/strict"

/** Enter a secondary feature through the phone-first More screen. The caller opens the drawer. */
export async function enterFromMore(page, label, path) {
	const more = page.getByRole("link", { name: "More", exact: true })
	assert.equal(await more.getAttribute("href"), "/more")
	await more.click()
	const destination = page
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: label, exact: true })
	await destination.waitFor()
	assert.equal(await destination.getAttribute("href"), path)
	await destination.click()
	await page.getByRole("heading", { name: label, exact: true }).waitFor()
}

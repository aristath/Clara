import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const appDir = join(root, 'apps', 'avatar-epaper')
const configPath = join(appDir, 'config.json')
const expressionsDir = join(appDir, 'images', 'expressions')
const vendorDir = join(appDir, 'vendor', 'waveshare_epd')

function fail(message) {
	console.error(`avatar-epaper check failed: ${message}`)
	process.exitCode = 1
}

function uniqueBaseNames(files, extension) {
	return new Set(
		files
			.filter((file) => file.toLowerCase().endsWith(extension))
			.map((file) => file.slice(0, -extension.length)),
	)
}

async function checkTheme(theme) {
	const themeDir = join(expressionsDir, theme)
	const files = await readdir(themeDir)
	const pngs = uniqueBaseNames(files, '.png')
	const notes = uniqueBaseNames(files, '.txt')

	if (pngs.size === 0) fail(`${theme} has no expression PNG files`)
	for (const name of pngs) {
		if (!notes.has(name)) fail(`${theme}/${name}.png is missing ${name}.txt`)
	}
	for (const name of notes) {
		if (!pngs.has(name)) fail(`${theme}/${name}.txt is missing ${name}.png`)
	}
	return pngs.size
}

const config = JSON.parse(await readFile(configPath, 'utf8'))
if (typeof config.theme !== 'string' || !config.theme.trim()) {
	fail('config.theme must be a non-empty string')
}
if (typeof config.port !== 'number' || !Number.isInteger(config.port)) {
	fail('config.port must be an integer')
}
if (config.port !== 2747) fail('config.port must remain 2747 for avatar API parity')
if (config.theme !== 'light') fail('config.theme must stay light for the e-paper surface')
if (config.maskColor !== '#ffffff') fail('config.maskColor must stay white for the e-paper surface')
const animationConfigKeys = [
	'switchMs',
	'switchTimingFunction',
	'switchSplicePixels',
	'snapScrollMs',
	'snapTimingFunction',
	'snapHoldMs',
	'glitchEnabled',
	'glitchIntervalMs',
	'glitchDurationMs',
	'glitchForceHorizontal',
	'glitchForceVertical',
	'glitchDiff',
	'glitchRandomEmotion',
	'driftEnabled',
	'driftIntervalMs',
	'driftPixels',
	'driftDurationMs',
	'driftTimingFunction',
	'driftHoldMs',
	'driftReturnMs',
	'driftReturnTimingFunction',
	'horizontalDriftEnabled',
	'horizontalDriftIntervalMs',
	'horizontalDriftPixels',
	'horizontalDriftDurationMs',
	'horizontalDriftTimingFunction',
]
for (const key of animationConfigKeys) {
	if (Object.hasOwn(config, key)) fail(`${key} must not exist in e-paper config`)
}
if (config.activityBridgeEnabled !== true) fail('activityBridgeEnabled must be true')
if (config.claraActivityUrl !== 'http://192.168.1.229:3000/api/activity/stream') {
	fail('claraActivityUrl must point at Clara Core on 192.168.1.229')
}
if (config.avatarStatusBridgeEnabled !== true) fail('avatarStatusBridgeEnabled must be true')
if (config.claraAvatarStatusUrl !== 'http://192.168.1.229:3000/api/avatar/status') {
	fail('claraAvatarStatusUrl must point at Clara Core on 192.168.1.229')
}
if (config.epaper?.captureIntervalMs !== 5000) fail('epaper.captureIntervalMs must be 5000')
if (config.epaper?.captureTimeoutMs !== 4000) fail('epaper.captureTimeoutMs must be 4000')
if (config.epaper?.displayUpdateTimeoutMs !== 20000) fail('epaper.displayUpdateTimeoutMs must be 20000')
if (config.epaper?.establishPanelOnStart !== true) fail('epaper.establishPanelOnStart must be true')
if (config.epaper?.displayMode !== 'hardware') fail('epaper.displayMode must be hardware')
for (const file of ['__init__.py', 'epd4in26.py', 'epdconfig.py']) {
	try {
		await readFile(join(vendorDir, file), 'utf8')
	} catch {
		fail(`missing vendored Waveshare driver file: ${file}`)
	}
}

const themes = (await readdir(expressionsDir, { withFileTypes: true }))
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name)

if (!themes.includes(config.theme)) fail(`configured theme "${config.theme}" does not exist`)

const counts = new Map()
for (const theme of themes) counts.set(theme, await checkTheme(theme))

if (process.exitCode) process.exit(process.exitCode)

console.log(`avatar-epaper ok: ${themes.map((theme) => `${theme}=${counts.get(theme)}`).join(', ')}`)

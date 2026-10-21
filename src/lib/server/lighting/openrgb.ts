import { createConnection, type Socket } from "node:net"
import { once } from "node:events"

export const LED_COUNT = 24
const BOARD = "ASUS ROG STRIX B650E-I GAMING WIFI"
const HEADER = "Addressable RGB Header 1"
export type Frame = string[]
export interface LightingDevice {
	read: () => Promise<Frame>
	prepare: () => Promise<void>
	write: (colors: Frame) => Promise<void>
	close: () => void
}

class Reader {
	position = 0
	constructor(readonly data: Buffer) {}
	u16(): number {
		const value = this.data.readUInt16LE(this.position)
		this.position += 2
		return value
	}
	u32(): number {
		const value = this.data.readUInt32LE(this.position)
		this.position += 4
		return value
	}
	text(): string {
		const size = this.u16()
		const value = this.data
			.subarray(this.position, this.position + size)
			.toString("utf8")
			.replace(/\0$/, "")
		this.position += size
		return value
	}
}

interface Zone {
	name: string
	min: number
	max: number
	count: number
}
interface Device {
	index: number
	name: string
	description: string
	location: string
	zones: Zone[]
	colors: Frame
}

/** The version-3 wire format remains supported by OpenRGB 1.1/protocol 6. */
export function parseDevice(index: number, data: Buffer): Device {
	const r = new Reader(data)
	if (r.u32() !== data.length) throw new Error("Invalid OpenRGB controller length")
	r.u32()
	const name = r.text()
	r.text()
	const description = r.text()
	r.text()
	r.text()
	const location = r.text()
	const modes = r.u16()
	r.u32()
	for (let i = 0; i < modes; i++) {
		r.text()
		r.position += 48
		const colors = r.u16()
		r.position += colors * 4
	}
	const zones: Zone[] = []
	const zoneCount = r.u16()
	for (let i = 0; i < zoneCount; i++) {
		const name = r.text()
		r.u32()
		zones.push({ name, min: r.u32(), max: r.u32(), count: r.u32() })
		const matrixSize = r.u16()
		r.position += matrixSize
	}
	const leds = r.u16()
	for (let i = 0; i < leds; i++) {
		r.text()
		r.u32()
	}
	const colors: Frame = []
	const count = r.u16()
	for (let i = 0; i < count; i++) {
		colors.push(data.subarray(r.position, r.position + 3).toString("hex"))
		r.position += 4
	}
	if (r.position !== data.length) throw new Error("Invalid OpenRGB controller data")
	return { index, name, description, location, zones, colors }
}

function integers(...values: number[]): Buffer {
	const buffer = Buffer.alloc(values.length * 4)
	values.forEach((value, index) => buffer.writeUInt32LE(value, index * 4))
	return buffer
}

export class OpenRgb implements LightingDevice {
	private buffer = Buffer.alloc(0)
	private readonly reader: AsyncIterator<Buffer>
	private board!: Device
	private zone = -1
	private constructor(private readonly socket: Socket) {
		this.reader = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>
	}

	static async connect(port = 6742, host = "127.0.0.1"): Promise<OpenRgb> {
		const socket = createConnection({ port, host })
		socket.setTimeout(5000, () => socket.destroy(new Error("OpenRGB SDK timed out")))
		// Retain an error listener even between awaited reads/writes.
		socket.on("error", () => {
			/* Requests observe socket errors through their awaited operations. */
		})
		const client = new OpenRgb(socket)
		try {
			await once(socket, "connect")
			socket.setTimeout(0)
			const version = await client.request(0, 40, integers(3))
			if (version.readUInt32LE() < 3) throw new Error("OpenRGB SDK protocol 3 or later is required")
			await client.send(0, 50, Buffer.from("Clara lighting\0"))
			const count = (await client.request(0, 0)).readUInt32LE()
			if (count > 1024) throw new Error("Invalid OpenRGB controller count")
			const boards: Device[] = []
			for (let i = 0; i < count; i++) {
				const device = await client.device(i)
				if (device.name === BOARD && device.description === "ASUS Aura USB Mainboard Device")
					boards.push(device)
			}
			if (boards.length !== 1) throw new Error("Expected one ASUS case-lighting controller")
			client.board = boards[0]
			const zones = client.board.zones
				.map((zone, index) => ({ zone, index }))
				.filter(({ zone }) => zone.name === HEADER)
			if (zones.length !== 1) throw new Error("Case-lighting header is missing or ambiguous")
			client.zone = zones[0].index
			return client
		} catch (error) {
			client.close()
			throw error
		}
	}

	close(): void {
		this.socket.destroy()
	}

	private async send(device: number, packet: number, data: Buffer = Buffer.alloc(0)): Promise<void> {
		const header = Buffer.concat([Buffer.from("ORGB"), integers(device, packet, data.length)])
		const timeout = setTimeout(() => this.socket.destroy(new Error("OpenRGB write timed out")), 5000)
		try {
			await new Promise<void>((resolve, reject) => {
				this.socket.write(Buffer.concat([header, data]), (error) => (error ? reject(error) : resolve()))
			})
		} finally {
			clearTimeout(timeout)
		}
	}

	private async take(size: number): Promise<Buffer> {
		while (this.buffer.length < size) {
			const next = await this.reader.next()
			if (next.done) throw new Error("OpenRGB disconnected")
			this.buffer = Buffer.concat([this.buffer, next.value])
		}
		const data = this.buffer.subarray(0, size)
		this.buffer = this.buffer.subarray(size)
		return data
	}

	private async request(device: number, packet: number, data: Buffer = Buffer.alloc(0)): Promise<Buffer> {
		const timeout = setTimeout(() => this.socket.destroy(new Error("OpenRGB response timed out")), 5000)
		try {
			await this.send(device, packet, data)
			for (let skipped = 0; skipped < 100; skipped++) {
				const header = await this.take(16)
				const length = header.readUInt32LE(12)
				if (header.toString("ascii", 0, 4) !== "ORGB" || length > 4 * 1024 * 1024)
					throw new Error("Invalid OpenRGB packet")
				const body = await this.take(length)
				const id = header.readUInt32LE(8)
				if (id === 100) throw new Error("OpenRGB device list changed; retry the lighting command")
				if (id === packet && header.readUInt32LE(4) === device) return body
			}
			throw new Error("Unexpected OpenRGB response")
		} finally {
			clearTimeout(timeout)
		}
	}

	private async device(index: number): Promise<Device> {
		return parseDevice(index, await this.request(index, 1, integers(3)))
	}

	async read(): Promise<Frame> {
		const device = await this.device(this.board.index)
		if (
			device.name !== this.board.name ||
			device.location !== this.board.location ||
			device.zones[this.zone]?.name !== HEADER
		)
			throw new Error("OpenRGB case-lighting controller changed")
		this.board = device
		const offset = device.zones.slice(0, this.zone).reduce((sum, zone) => sum + zone.count, 0)
		return device.colors.slice(offset, offset + device.zones[this.zone].count)
	}

	async prepare(): Promise<void> {
		const zone = this.board.zones[this.zone]
		if (zone.count !== LED_COUNT) {
			if (zone.min > LED_COUNT || zone.max < LED_COUNT) throw new Error("Case header does not support 24 LEDs")
			await this.send(this.board.index, 1000, integers(this.zone, LED_COUNT))
			await this.read()
		}
		if (this.board.zones[this.zone].count !== LED_COUNT) throw new Error("OpenRGB did not configure 24 LEDs")
		await this.send(this.board.index, 1100)
	}

	async write(colors: Frame): Promise<void> {
		if (colors.length !== LED_COUNT || colors.some((c) => !/^[0-9a-f]{6}$/.test(c)))
			throw new Error("Expected 24 RGB hex colors")
		const data = Buffer.alloc(10 + colors.length * 4)
		data.writeUInt32LE(data.length, 0)
		data.writeUInt32LE(this.zone, 4)
		data.writeUInt16LE(colors.length, 8)
		colors.forEach((color, index) => Buffer.from(color, "hex").copy(data, 10 + index * 4))
		await this.send(this.board.index, 1051, data)
	}
}

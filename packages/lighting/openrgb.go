package lighting

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"net"
	"strings"
	"sync"
	"time"
)

const boardName = "ASUS ROG STRIX B650E-I GAMING WIFI"
const headerName = "Addressable RGB Header 1"

type zone struct {
	Name            string
	Min, Max, Count uint32
}
type device struct {
	Index                       uint32
	Name, Description, Location string
	Zones                       []zone
	Colors                      Frame
}
type reader struct {
	data     []byte
	position int
	err      error
}

func (r *reader) take(size int) []byte {
	if size < 0 || size > len(r.data)-r.position {
		r.err = fmt.Errorf("Invalid OpenRGB controller data")
		return make([]byte, max(0, min(size, 4)))
	}
	v := r.data[r.position : r.position+size]
	r.position += size
	return v
}
func (r *reader) u16() uint16 {
	b := r.take(2)
	if r.err != nil {
		return 0
	}
	return binary.LittleEndian.Uint16(b)
}
func (r *reader) u32() uint32 {
	b := r.take(4)
	if r.err != nil {
		return 0
	}
	return binary.LittleEndian.Uint32(b)
}
func (r *reader) text() string {
	size := int(r.u16())
	b := r.take(size)
	if len(b) > 0 && b[len(b)-1] == 0 {
		b = b[:len(b)-1]
	}
	return j.UTF8(string(b))
}
func parseDevice(index uint32, data []byte) (device, error) {
	r := reader{data: data}
	result := device{Index: index}
	if int(r.u32()) != len(data) || r.err != nil {
		return result, fmt.Errorf("Invalid OpenRGB controller length")
	}
	r.u32()
	result.Name = r.text()
	r.text()
	result.Description = r.text()
	r.text()
	r.text()
	result.Location = r.text()
	modes := r.u16()
	r.u32()
	for i := 0; i < int(modes) && r.err == nil; i++ {
		r.text()
		r.take(48)
		count := r.u16()
		r.take(int(count) * 4)
	}
	zones := r.u16()
	for i := 0; i < int(zones) && r.err == nil; i++ {
		name := r.text()
		r.u32()
		result.Zones = append(result.Zones, zone{name, r.u32(), r.u32(), r.u32()})
		size := r.u16()
		r.take(int(size))
	}
	leds := r.u16()
	for i := 0; i < int(leds) && r.err == nil; i++ {
		r.text()
		r.u32()
	}
	colors := r.u16()
	for i := 0; i < int(colors) && r.err == nil; i++ {
		b := r.take(4)
		if r.err == nil {
			result.Colors = append(result.Colors, hex.EncodeToString(b[:3]))
		}
	}
	if r.err != nil || r.position != len(data) {
		return result, fmt.Errorf("Invalid OpenRGB controller data")
	}
	return result, nil
}
func integers(values ...uint32) []byte {
	b := make([]byte, len(values)*4)
	for i, v := range values {
		binary.LittleEndian.PutUint32(b[i*4:], v)
	}
	return b
}

type LightingDevice interface {
	Read() (Frame, error)
	Prepare() error
	Write(Frame) error
	Close()
}
type OpenRGB struct {
	conn  net.Conn
	board device
	zone  int
	close sync.Once
	stop  func() bool
}

func (c *OpenRGB) Close() {
	c.close.Do(func() {
		if c.stop != nil {
			c.stop()
		}
		_ = c.conn.Close()
	})
}
func Connect(ctx context.Context, address string) (LightingDevice, error) {
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", address)
	if err != nil {
		var timed net.Error
		if errors.As(err, &timed) && timed.Timeout() {
			return nil, fmt.Errorf("OpenRGB SDK timed out")
		}
		return nil, err
	}
	c := &OpenRGB{conn: conn, zone: -1}
	c.stop = context.AfterFunc(ctx, func() { _ = conn.Close() })
	if err = c.initialize(); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}
func (c *OpenRGB) initialize() error {
	version, err := c.request(0, 40, integers(3))
	if err != nil {
		return err
	}
	if len(version) < 4 || binary.LittleEndian.Uint32(version) < 3 {
		return fmt.Errorf("OpenRGB SDK protocol 3 or later is required")
	}
	if err = c.send(0, 50, []byte("Clara lighting\x00")); err != nil {
		return err
	}
	data, err := c.request(0, 0, nil)
	if err != nil {
		return err
	}
	if len(data) < 4 {
		return fmt.Errorf("Invalid OpenRGB controller count")
	}
	count := binary.LittleEndian.Uint32(data)
	if count > 1024 {
		return fmt.Errorf("Invalid OpenRGB controller count")
	}
	boards := []device{}
	for i := uint32(0); i < count; i++ {
		d, err := c.device(i)
		if err != nil {
			return err
		}
		if d.Name == boardName && d.Description == "ASUS Aura USB Mainboard Device" {
			boards = append(boards, d)
		}
	}
	if len(boards) != 1 {
		return fmt.Errorf("Expected one ASUS case-lighting controller")
	}
	c.board = boards[0]
	for i, z := range c.board.Zones {
		if z.Name == headerName {
			if c.zone != -1 {
				return fmt.Errorf("Case-lighting header is missing or ambiguous")
			}
			c.zone = i
		}
	}
	if c.zone < 0 {
		return fmt.Errorf("Case-lighting header is missing or ambiguous")
	}
	return nil
}
func (c *OpenRGB) send(index, packet uint32, data []byte) error {
	if err := c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return err
	}
	frame := append(append([]byte("ORGB"), integers(index, packet, uint32(len(data)))...), data...)
	for len(frame) > 0 {
		n, err := c.conn.Write(frame)
		if err != nil {
			var timed net.Error
			if errors.As(err, &timed) && timed.Timeout() {
				return fmt.Errorf("OpenRGB write timed out")
			}
			return err
		}
		if n == 0 {
			return io.ErrNoProgress
		}
		frame = frame[n:]
	}
	return nil
}
func (c *OpenRGB) readExact(data []byte) error {
	_, err := io.ReadFull(c.conn, data)
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return fmt.Errorf("OpenRGB disconnected")
	}
	var timed net.Error
	if errors.As(err, &timed) && timed.Timeout() {
		return fmt.Errorf("OpenRGB response timed out")
	}
	return err
}
func (c *OpenRGB) request(index, packet uint32, data []byte) ([]byte, error) {
	if err := c.conn.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return nil, err
	}
	if err := c.send(index, packet, data); err != nil {
		return nil, err
	}
	for skipped := 0; skipped < 100; skipped++ {
		header := make([]byte, 16)
		if err := c.readExact(header); err != nil {
			return nil, err
		}
		length := binary.LittleEndian.Uint32(header[12:])
		if !bytes.Equal(header[:4], []byte("ORGB")) || length > 4*1024*1024 {
			return nil, fmt.Errorf("Invalid OpenRGB packet")
		}
		body := make([]byte, int(length))
		if err := c.readExact(body); err != nil {
			return nil, err
		}
		id := binary.LittleEndian.Uint32(header[8:])
		if id == 100 {
			return nil, fmt.Errorf("OpenRGB device list changed; retry the lighting command")
		}
		if id == packet && binary.LittleEndian.Uint32(header[4:]) == index {
			return body, nil
		}
	}
	return nil, fmt.Errorf("Unexpected OpenRGB response")
}
func (c *OpenRGB) device(index uint32) (device, error) {
	data, err := c.request(index, 1, integers(3))
	if err != nil {
		return device{}, err
	}
	return parseDevice(index, data)
}
func (c *OpenRGB) Read() (Frame, error) {
	d, err := c.device(c.board.Index)
	if err != nil {
		return nil, err
	}
	if d.Name != c.board.Name || d.Location != c.board.Location || c.zone >= len(d.Zones) || d.Zones[c.zone].Name != headerName {
		return nil, fmt.Errorf("OpenRGB case-lighting controller changed")
	}
	c.board = d
	offset := uint64(0)
	for _, z := range d.Zones[:c.zone] {
		offset += uint64(z.Count)
	}
	end := offset + uint64(d.Zones[c.zone].Count)
	if end > uint64(len(d.Colors)) {
		return nil, fmt.Errorf("Invalid OpenRGB controller data")
	}
	return append(Frame{}, d.Colors[int(offset):int(end)]...), nil
}
func (c *OpenRGB) Prepare() error {
	z := c.board.Zones[c.zone]
	if z.Count != LEDCount {
		if z.Min > LEDCount || z.Max < LEDCount {
			return fmt.Errorf("Case header does not support 24 LEDs")
		}
		if err := c.send(c.board.Index, 1000, integers(uint32(c.zone), LEDCount)); err != nil {
			return err
		}
		if _, err := c.Read(); err != nil {
			return err
		}
	}
	if c.board.Zones[c.zone].Count != LEDCount {
		return fmt.Errorf("OpenRGB did not configure 24 LEDs")
	}
	return c.send(c.board.Index, 1100, nil)
}
func (c *OpenRGB) Write(colors Frame) error {
	if len(colors) != LEDCount {
		return fmt.Errorf("Expected 24 RGB hex colors")
	}
	data := make([]byte, 10+len(colors)*4)
	binary.LittleEndian.PutUint32(data, uint32(len(data)))
	binary.LittleEndian.PutUint32(data[4:], uint32(c.zone))
	binary.LittleEndian.PutUint16(data[8:], uint16(len(colors)))
	for i, color := range colors {
		if len(color) != 6 || !colorPattern.MatchString(color) || strings.ToLower(color) != color {
			return fmt.Errorf("Expected 24 RGB hex colors")
		}
		decoded, err := hex.DecodeString(color)
		if err != nil {
			return err
		}
		copy(data[10+i*4:], decoded)
	}
	return c.send(c.board.Index, 1051, data)
}

// Package lightingtest provides the controlled OpenRGB peer used by native
// package and application integration tests. It never connects to hardware.
package lightingtest

import (
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"sync"
	"testing"
)

type Packet struct {
	Device, ID uint32
	Body       []byte
}
type SDK struct {
	Address                              string
	mu                                   sync.Mutex
	listener                             net.Listener
	sockets                              map[net.Conn]bool
	workers                              sync.WaitGroup
	colors                               []string
	writes                               [][]string
	packets                              []Packet
	held                                 bool
	paused                               chan struct{}
	badPacket, rejectReadback, failWrite bool
	connections                          int
}

func NewSDK(t testing.TB, initial ...[]string) *SDK {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &SDK{Address: listener.Addr().String(), listener: listener, sockets: map[net.Conn]bool{}}
	for i := 0; i < 24; i++ {
		color := "800000"
		if i >= 12 {
			color = "000080"
		}
		s.colors = append(s.colors, color)
	}
	if len(initial) > 0 {
		s.colors = append([]string{}, initial[0]...)
	}
	s.workers.Add(1)
	go func() {
		defer s.workers.Done()
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			s.mu.Lock()
			s.sockets[conn] = true
			s.connections++
			s.mu.Unlock()
			s.workers.Add(1)
			go func() { defer s.workers.Done(); s.serve(conn) }()
		}
	}()
	t.Cleanup(s.Close)
	return s
}

func (s *SDK) Close() {
	_ = s.listener.Close()
	s.mu.Lock()
	for conn := range s.sockets {
		_ = conn.Close()
	}
	s.mu.Unlock()
	s.workers.Wait()
}
func (s *SDK) SetHeld(v bool) { s.mu.Lock(); s.held = v; s.mu.Unlock() }

// PauseNext retains one reply for later delivery. SetHeld instead drops replies,
// matching the original TS fixture used for cancellation and independent reads.
func (s *SDK) PauseNext(t testing.TB) func() {
	s.mu.Lock()
	paused := make(chan struct{})
	s.paused = paused
	s.mu.Unlock()
	var once sync.Once
	release := func() { once.Do(func() { close(paused) }) }
	t.Cleanup(release)
	return release
}
func (s *SDK) SetBadPacket(v bool)      { s.mu.Lock(); s.badPacket = v; s.mu.Unlock() }
func (s *SDK) SetRejectReadback(v bool) { s.mu.Lock(); s.rejectReadback = v; s.mu.Unlock() }
func (s *SDK) SetFailWrite(v bool)      { s.mu.Lock(); s.failWrite = v; s.mu.Unlock() }
func (s *SDK) Connections() int         { s.mu.Lock(); defer s.mu.Unlock(); return s.connections }
func (s *SDK) Colors() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string{}, s.colors...)
}
func (s *SDK) Writes() [][]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make([][]string, len(s.writes))
	for i, row := range s.writes {
		result[i] = append([]string{}, row...)
	}
	return result
}
func (s *SDK) Packets() []Packet {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Packet{}, s.packets...)
}

func u32(values ...uint32) []byte {
	b := make([]byte, 4*len(values))
	for i, v := range values {
		binary.LittleEndian.PutUint32(b[i*4:], v)
	}
	return b
}
func u16(v int) []byte     { b := make([]byte, 2); binary.LittleEndian.PutUint16(b, uint16(v)); return b }
func text(v string) []byte { return append(u16(len(v)+1), append([]byte(v), 0)...) }
func concat(parts ...[]byte) []byte {
	var result []byte
	for _, part := range parts {
		result = append(result, part...)
	}
	return result
}

// This is the original test-sdk.ts protocol-3 descriptor, including an unrelated
// GPU and motherboard zone. Writes must address only header 1 of device 1.
func descriptor(colors []string, board bool) []byte {
	mode := concat(text("Direct"), make([]byte, 48), u16(1), []byte{1, 2, 3, 0})
	zone := func(name string, count, max int) []byte {
		return concat(text(name), u32(1, 0, uint32(max), uint32(count)), u16(0))
	}
	name, description, location := "GPU", "GPU", "I2C GPU"
	kind := uint32(2)
	zones := zone("GPU", 1, 1)
	all := []string{"aabbcc"}
	zoneCount := 1
	if board {
		kind = 0
		name = "ASUS ROG STRIX B650E-I GAMING WIFI"
		description = "ASUS Aura USB Mainboard Device"
		location = "HID: /dev/hidraw1"
		zoneCount = 2
		zones = concat(zone("Aura Mainboard", 1, 1), zone("Addressable RGB Header 1", len(colors), 500))
		all = append([]string{"112233"}, colors...)
	}
	body := concat(u32(kind), text(name), text("ASUS"), text(description), text("v1"), text("serial"), text(location), u16(1), u32(0), mode, u16(zoneCount), zones, u16(len(all)))
	for i := range all {
		body = append(body, concat(text(fmt.Sprintf("LED %d", i)), u32(uint32(i)))...)
	}
	body = append(body, u16(len(all))...)
	for _, color := range all {
		data, _ := hex.DecodeString(color)
		body = append(body, append(data, 0)...)
	}
	return concat(u32(uint32(len(body)+4)), body)
}

func (s *SDK) serve(conn net.Conn) {
	defer func() { _ = conn.Close(); s.mu.Lock(); delete(s.sockets, conn); s.mu.Unlock() }()
	for {
		header := make([]byte, 16)
		if _, err := io.ReadFull(conn, header); err != nil {
			return
		}
		device, id, size := binary.LittleEndian.Uint32(header[4:]), binary.LittleEndian.Uint32(header[8:]), binary.LittleEndian.Uint32(header[12:])
		if string(header[:4]) != "ORGB" || size > 1<<20 {
			return
		}
		body := make([]byte, size)
		if _, err := io.ReadFull(conn, body); err != nil {
			return
		}
		s.mu.Lock()
		s.packets = append(s.packets, Packet{device, id, body})
		if s.held {
			s.mu.Unlock()
			continue
		}
		if paused := s.paused; paused != nil {
			s.paused = nil
			s.mu.Unlock()
			<-paused
			s.mu.Lock()
		}
		var response []byte
		switch id {
		case 40:
			response = u32(6)
		case 0:
			response = u32(2)
		case 1:
			response = descriptor(s.colors, device == 1)
		case 1000:
			if len(body) < 8 {
				s.mu.Unlock()
				return
			}
			s.colors = make([]string, binary.LittleEndian.Uint32(body[4:]))
			for i := range s.colors {
				s.colors[i] = "000000"
			}
		case 1051:
			if s.failWrite || len(body) < 10 {
				s.mu.Unlock()
				return
			}
			count := int(binary.LittleEndian.Uint16(body[8:]))
			if len(body) < 10+count*4 {
				s.mu.Unlock()
				return
			}
			s.colors = make([]string, count)
			for i := range s.colors {
				s.colors[i] = hex.EncodeToString(body[10+i*4 : 13+i*4])
			}
			s.writes = append(s.writes, append([]string{}, s.colors...))
			if s.rejectReadback {
				for i := range s.colors {
					s.colors[i] = "000000"
				}
			}
		}
		magic := "ORGB"
		if s.badPacket {
			magic = "BAD!"
		}
		s.mu.Unlock()
		if response != nil {
			frame := concat([]byte(magic), u32(device, id, uint32(len(response))), response)
			if _, err := conn.Write(frame[:7]); err != nil {
				return
			}
			if _, err := conn.Write(frame[7:]); err != nil {
				return
			}
		}
	}
}

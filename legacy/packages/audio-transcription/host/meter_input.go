package host

import (
	"encoding/binary"
	"math"
	"time"
)

type Level struct {
	Peak      float64 `json:"peak"`
	Available bool    `json:"available"`
}
type inputMeter struct {
	r       *Runtime
	user    string
	peak    float64
	updated time.Time
	tail    byte
	hasTail bool
}

func (r *Runtime) openInputMeter(user string) *inputMeter {
	m := &inputMeter{r: r, user: user}
	r.mu.Lock()
	r.inputMeters[m] = struct{}{}
	r.mu.Unlock()
	return m
}
func (m *inputMeter) Write(data []byte) float64 {
	r := m.r
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, exists := r.inputMeters[m]; !exists || len(data) == 0 {
		return 0
	}
	peak, offset := 0.0, 0
	if m.hasTail {
		peak = math.Abs(float64(int16(uint16(m.tail)|uint16(data[0])<<8))) / 32768
		offset = 1
	}
	for ; offset+1 < len(data); offset += 2 {
		peak = math.Max(peak, math.Abs(float64(int16(binary.LittleEndian.Uint16(data[offset:]))))/32768)
	}
	m.hasTail = offset < len(data)
	if m.hasTail {
		m.tail = data[offset]
	}
	if !r.inputUsers[m.user] {
		m.peak = 0
	}
	m.peak = math.Max(m.peak, peak)
	m.updated = time.Now()
	return peak
}
func (m *inputMeter) Close() { m.r.mu.Lock(); delete(m.r.inputMeters, m); m.r.mu.Unlock() }
func (r *Runtime) inputLevelLocked(user string) Level {
	level := Level{}
	now := time.Now()
	for m := range r.inputMeters {
		if m.user != user {
			continue
		}
		level.Available = true
		if now.Sub(m.updated) < 200*time.Millisecond {
			level.Peak = math.Max(level.Peak, m.peak)
		}
	}
	return level
}
func (r *Runtime) InputLevel(user string) Level {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.inputLevelLocked(user)
}
func (r *Runtime) SetInputUsers(users []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.inputUsers = map[string]bool{}
	for _, user := range users {
		r.inputUsers[user] = true
	}
}
func (r *Runtime) inputLevels(reset bool) map[string]Level {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := map[string]Level{}
	for user := range r.inputUsers {
		out[user] = r.inputLevelLocked(user)
	}
	if reset && len(r.inputUsers) > 0 {
		for m := range r.inputMeters {
			m.peak = 0
		}
	}
	return out
}

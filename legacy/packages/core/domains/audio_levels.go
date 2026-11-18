package domains

import (
	"context"
	"net/http"
	"sort"
	"sync"
	"time"

	auth "github.com/aristath/go-auth"
	j "github.com/aristath/go-storage/jsonvalue"
)

type audioLevelReader struct {
	user, kind string
	latest     chan *j.Object
}

// Every reader sees the same peak window. Per-reader polling would reset the
// shared native meters and steal peaks from the other SSE/WebSocket consumers.
type audioLevels struct {
	sync.Mutex
	readers map[*audioLevelReader]bool
	config  *j.Object
	wake    chan struct{}
	stop    chan struct{}
	done    chan struct{}
	started bool
	closed  bool
	ctx     context.Context
	cancel  context.CancelFunc
}

func (m *audioLevels) init() {
	m.readers = map[*audioLevelReader]bool{}
	m.wake, m.stop, m.done = make(chan struct{}, 1), make(chan struct{}), make(chan struct{})
	m.ctx, m.cancel = context.WithCancel(context.Background())
}

func (m *audioLevels) close() {
	m.Lock()
	if !m.closed {
		m.closed = true
		close(m.stop)
		m.cancel()
	}
	started := m.started
	m.Unlock()
	if started {
		<-m.done
	}
}

func (p *ExecutionProvider) StreamLevels(w http.ResponseWriter, r *http.Request, user string, input *j.Object) {
	_, err := auth.RequireUserID(user, "user id")
	kind := stringValue(input.Get("channel"))
	config := objectValue(input.Get("config"))
	if err != nil || kind != "input" && kind != "output" || config == nil {
		jsonResponse(w, 400, j.New("error", "Invalid audio meter subscription"))
		return
	}
	m := &p.audioLevels
	reader := &audioLevelReader{user, kind, make(chan *j.Object, 1)}
	m.Lock()
	if m.closed {
		m.Unlock()
		jsonResponse(w, 503, j.New("error", "Audio meters are shutting down"))
		return
	}
	m.readers[reader], m.config = true, config.Copy()
	if !m.started {
		m.started = true
		go p.pollAudioLevels()
	}
	m.Unlock()
	wakeLive(m.wake)
	defer func() {
		m.Lock()
		delete(m.readers, reader)
		m.Unlock()
		wakeLive(m.wake)
	}()
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	_ = http.NewResponseController(w).Flush()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-m.stop:
			return
		case level := <-reader.latest:
			if _, err := (flushedMediaWriter{w}).Write(append(j.Encode(level), '\n')); err != nil {
				return
			}
		}
	}
}

func (p *ExecutionProvider) pollAudioLevels() {
	m := &p.audioLevels
	defer close(m.done)
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	configured := ""
	repairAfter := time.Time{}
	tick := ticker.C
	for {
		select {
		case <-m.stop:
			m.Lock()
			config := m.config
			m.Unlock()
			_, _ = p.audioValue(context.Background(), "clara", config, j.New("op", "meter-users", "inputUsers", []any{}, "outputUsers", []any{}))
			return
		case <-tick:
		case <-m.wake:
			tick = ticker.C
		}
		m.Lock()
		config := m.config
		readers := make([]*audioLevelReader, 0, len(m.readers))
		users := map[string]map[string]bool{"input": {}, "output": {}}
		for reader := range m.readers {
			readers = append(readers, reader)
			users[reader.kind][reader.user] = true
		}
		m.Unlock()
		if time.Now().Before(repairAfter) {
			continue
		}
		request := j.New("op", "meter-users")
		for _, kind := range []string{"input", "output"} {
			ids := []string{}
			for user := range users[kind] {
				ids = append(ids, user)
			}
			sort.Strings(ids)
			selected := make([]any, len(ids))
			for index, id := range ids {
				selected[index] = id
			}
			request.Set(kind+"Users", selected)
		}
		fingerprint := string(j.Encode(request))
		var reply *j.Object
		var err error
		if fingerprint != configured {
			reply, err = p.audioValue(m.ctx, "clara", config, request)
			if err == nil && !reply.Has("error") {
				configured = fingerprint
			}
		}
		if err == nil && !reply.Has("error") && len(readers) > 0 {
			reply, err = p.audioValue(m.ctx, "clara", config, j.New("op", "levels", "reset", true))
		}
		failed := err != nil || reply.Has("error")
		if failed {
			configured = ""
			repairAfter = time.Now().Add(time.Second)
		} else if len(readers) == 0 {
			tick = nil
		}
		for _, reader := range readers {
			level := objectValue(objectValue(objectValue(reply.Get("result")).Get(reader.kind)).Get(reader.user))
			if level == nil || failed {
				level = j.New("peak", float64(0), "available", false)
			}
			frame := level.Copy().Merge(j.New("type", "level"))
			select {
			case reader.latest <- frame:
			default:
				select {
				case <-reader.latest:
				default:
				}
				select {
				case reader.latest <- frame:
				default:
				}
			}
		}
	}
}

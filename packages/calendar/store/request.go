package store

import (
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"

	"maps"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"syscall"
	"time"
)

// Engine serializes access to each process-owned store, as Core did before the port.
// Production uses the live clock; an explicit now supports deterministic tests.
type Engine struct {
	mu     sync.Mutex
	known  map[string]map[float64]bool
	guards storage.DirectoryObservations
	stores map[string]*fileStore
}

func NewEngine() *Engine {
	return &Engine{known: map[string]map[float64]bool{}, guards: storage.DirectoryObservations{}, stores: map[string]*fileStore{}}
}

func (e *Engine) Run(q Object) (any, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.run(q)
}
func (e *Engine) run(q Object) (any, error) {

	q = j.NumberFields(q, "now", "at", "createdAt", "limit")
	// Record IDs are numeric; outbox IDs are opaque strings, even when they look numeric.
	switch text(q["op"]) {
	case "get", "record", "deletedAt", "update", "delete":
		q["id"] = j.Number(q["id"])
	}
	if context := object(q["context"]); context != nil {
		q["context"] = j.NumberFields(context, "expectedRevision")
	}
	for _, key := range []string{"input", "patch"} {
		if source := object(q[key]); source != nil {
			fields := maps.Clone(source)
			if value, ok := fields["allDay"]; ok {
				fields["allDay"] = j.Bool(value)
			}
			q[key] = fields
		}
	}
	op := text(q["op"])
	root := text(q["directory"])
	if root == "" {
		return nil, errors.New("Event directory is required")
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	// Reopening must get its own cache and recovery state, as in Core.
	key := root + "\x00" + text(q["handle"])
	files := e.stores[key]
	if files == nil {
		files = &fileStore{root: root}
		e.stores[key] = files
	}
	if e.known[root] == nil {
		e.known[root] = map[float64]bool{}
	}
	files.known = e.known[root]
	files.guard = func(establish bool) error { return e.guard(root, establish) }
	files.now = func() float64 { return float64(time.Now().UnixMilli()) }
	if now, ok := q["now"].(float64); ok {
		files.now = func() float64 { return now }
	}
	// Request configuration stays local while normalization yields to other requests.
	s := &store{
		files:      files,
		configPath: text(q["calendarConfig"]),
		suspend: func() func() {
			e.mu.Unlock()
			return e.mu.Lock
		},
	}
	context := object(q["context"])
	switch op {
	case "ensure":
		return nil, s.files.ensure()
	case "create":
		return s.create(object(q["input"]), context)
	case "update":
		return s.update(q["id"], object(q["patch"]), context)
	case "delete":
		return s.delete(q["id"], context)
	case "get", "record":
		r, err := s.files.get(q["id"])
		if err != nil || r == nil {
			return nil, err
		}
		if op == "record" {
			return r, nil
		}
		return publicItem(r), nil
	case "deletedAt":
		return s.files.deletedAt(q["id"])
	case "snapshot":
		result, err := s.files.snapshot(true)
		if err != nil {
			return nil, err
		}
		return result["items"], nil
	case "query", "queryResult":
		result, err := s.query(object(q["options"]))
		if err != nil {
			return nil, err
		}
		if op == "queryResult" {
			return result, nil
		}
		for _, warning := range array(result["warnings"]) {
			fmt.Fprintln(os.Stderr, warning)
		}
		return result["items"], nil
	case "close":
		delete(e.stores, key)
		return nil, nil
	default:
		return s.outbox(op, q)
	}
}

// Dispatch admits requests in input order, then allows calendar work to yield
// to later reads/edits. Replies can complete in a different order.
func (e *Engine) Dispatch(input []byte) <-chan []byte {
	started := make(chan struct{})
	result := make(chan []byte, 1)
	go func() { result <- e.request(input, started) }()
	<-started
	return result
}
func (e *Engine) request(input []byte, started chan<- struct{}) []byte {
	e.mu.Lock()
	defer e.mu.Unlock()
	close(started)
	var q Object
	if err := decode(input, &q); err != nil {
		return Reply(nil, err)
	}
	if q == nil {
		return Reply(nil, errors.New("Expected event request"))
	}
	value, err := e.run(q)
	return Reply(value, err)
}

func Reply(value any, err error) []byte {
	reply := Object{"value": value}
	if err != nil {
		reply = Object{"error": err.Error()}
		var errno syscall.Errno
		if errors.As(err, &errno) {
			reply["errno"] = -int(errno)
		}
	}
	b, err := jsonBytes(reply, false)
	if err != nil {
		return []byte(fmt.Sprintf(`{"error":%q}`, err.Error()))
	}
	return b
}

// Checkpoint binds initialized stores to their original directories across owner replacement.
func (e *Engine) Checkpoint() map[string][]storage.DirectoryIdentity {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.guards.Snapshot()
}
func (e *Engine) Observe(guards map[string][]storage.DirectoryIdentity) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.guards.Restore(guards)
}
func (e *Engine) guard(root string, establish bool) error {
	if establish {
		return e.guards.Remember(root, "items", "operations", "outbox", "deleted")
	}
	return e.guards.Check(root)
}

func (e *Engine) KnownRecords() map[string][]float64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	result := map[string][]float64{}
	for root, known := range e.known {
		ids := []float64{}
		for id := range known {
			ids = append(ids, id)
		}
		sort.Float64s(ids)
		result[root] = ids
	}
	return result
}
func (e *Engine) ObserveRecords(records map[string][]float64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for root, ids := range records {
		if e.known[root] == nil {
			known := map[float64]bool{}
			for _, id := range ids {
				known[id] = true
			}
			e.known[root] = known
		}
	}
}

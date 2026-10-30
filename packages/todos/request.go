package todos

import (
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

// Engine serializes access to each process-owned store, as Core did before the port.
// Request timestamps retain the caller's clock, including tests using a controlled clock.
type Engine struct {
	mu     sync.Mutex
	stores map[string]*store
}

func NewEngine() *Engine { return &Engine{stores: map[string]*store{}} }

func (e *Engine) Run(q Object) (any, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.run(q)
}
func (e *Engine) run(q Object) (any, error) {

	q = storage.NumberFields(q, "now", "at", "createdAt", "limit")
	// Record IDs are numeric; outbox IDs are opaque strings, even when they look numeric.
	switch text(q["op"]) {
	case "get", "successor", "update", "delete":
		q["id"] = storage.Number(q["id"])
	}
	for _, key := range []string{"context", "options", "input", "patch"} {
		if source := object(q[key]); source != nil {
			fields := storage.NumberFields(source, "expectedRevision", "limit", "sortOrder")
			for _, field := range []string{"dependencyIds", "dependentIds"} {
				if ids, ok := fields[field].([]any); ok {
					fields[field] = storage.Numbers(ids)
				}
			}
			for _, field := range []string{"done", "archived"} {
				if value, ok := fields[field]; ok {
					fields[field] = storage.Bool(value)
				}
			}
			q[key] = fields
		}
	}
	op := text(q["op"])
	if op == "matchesMany" {
		items := array(q["items"])
		result := make([]bool, len(items))
		matches := keywordMatcher(text(q["query"]))
		for i, item := range items {
			result[i] = matches(object(item))
		}
		return result, nil
	}
	root := text(q["directory"])
	if root == "" {
		return nil, errors.New("Todo directory is required")
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	s := e.stores[root]
	if s == nil {
		s = &store{files: &fileStore{root: root, now: func() float64 { return float64(time.Now().UnixMilli()) }}}
		e.stores[root] = s
	}
	s.files.now = func() float64 { return float64(time.Now().UnixMilli()) }
	if now, ok := q["now"].(float64); ok {
		s.files.now = func() float64 { return now }
	}
	s.configPath = text(q["calendarConfig"])
	// Each request keeps its config while date arithmetic yields. Storage uses
	// the latest caller clock, just as Core's Date.now did between awaits.
	requestStore := *s
	s = &requestStore
	s.suspend = func() func() {
		e.mu.Unlock()
		return e.mu.Lock
	}
	context := object(q["context"])
	switch op {
	case "create":
		return s.create(object(q["input"]), context)
	case "update":
		return s.update(q["id"], object(q["patch"]), context)
	case "delete":
		return s.delete(q["id"], context)
	case "get", "successor":
		r, err := s.get(q["id"])
		if err != nil || r == nil {
			return nil, err
		}
		if op == "successor" {
			if !truthy(r["successorId"]) {
				return nil, nil
			}
			r, err = s.get(r["successorId"])
			if err != nil || r == nil {
				return nil, err
			}
		}
		return publicItem(r), nil
	case "query", "queryResult":
		options := object(q["options"])
		if options == nil {
			options = Object{}
		}
		result, err := s.query(options, op == "queryResult")
		if err != nil {
			return nil, err
		}
		if op == "queryResult" {
			return result, nil
		}
		return result["items"], nil
	case "page":
		return s.page(object(q["options"]))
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
		return Reply(nil, errors.New("Expected todo request"))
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

package playbooks

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (e *pendingSave) Unwrap() error   { return e.error }
func (e *pendingBefore) Unwrap() error { return e.error }

type owner struct {
	mu                sync.Mutex
	files             *Files
	timer             *time.Timer
	closed            bool
	restored          bool
	id                string
	inventoryRestored bool
	inventoryRequired bool
}

func (o *owner) schedule() {
	if o.closed || o.timer != nil {
		return
	}
	o.timer = time.AfterFunc(retryDelay, func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		o.timer = nil
		if o.closed {
			return
		}
		o.files.retryNow()
		if o.files.hasRetry() {
			o.schedule()
		}
	})
}

// Engine serializes each writer while unrelated playbook roots remain independent.
// Existing synchronous TypeScript transactions can span several requests.
type Engine struct {
	mu                 sync.Mutex
	definitionsMu      sync.Mutex
	definitionOwner    string
	definitionRevision uint64
	definitionKnown    map[string]*definitionSource
	owners             map[string]*owner
}

func NewEngine() *Engine {
	return &Engine{owners: map[string]*owner{}, definitionOwner: fmt.Sprintf("definitions:%d:%s", time.Now().UnixNano(), uuid())}
}
func (e *Engine) Close() {
	e.mu.Lock()
	owners := e.owners
	e.owners = map[string]*owner{}
	e.mu.Unlock()
	for _, o := range owners {
		o.mu.Lock()
		o.closed = true
		if o.timer != nil {
			o.timer.Stop()
		}
		_ = o.files.close()
		o.mu.Unlock()
	}
}
func reply(value any, err error) *Object {
	if err == nil {
		return j.New("value", value)
	}
	kind := "domain"
	if isStorage(err) {
		kind = "storage"
	}
	var before *pendingBefore
	if errors.As(err, &before) {
		kind = "pending-before"
	}
	var pending *pendingSave
	if errors.As(err, &pending) {
		kind = "pending"
	}
	detail := errorDetail(err)
	detail.Set("kind", kind)
	return j.New("error", detail)
}
func errorDetail(err error) *Object {
	detail := j.New("message", err.Error())
	var uncertain *uncertainHelper
	if errors.As(err, &uncertain) {
		detail.Set("outcomeUnknown", true)
	}
	var path *os.PathError
	if errors.As(err, &path) {
		detail.Set("path", path.Path)
		detail.Set("syscall", path.Op)
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		detail.Set("errno", -int(errno))
	}
	if cause := errors.Unwrap(err); cause != nil {
		detail.Set("cause", errorDetail(cause))
	}
	return detail
}
func (e *Engine) Execute(q *Object) *Object {
	if q == nil {
		return reply(nil, errors.New("Expected playbook request"))
	}
	if q.Get("domain") == "run-state" {
		value, err := runStateRequest(q)
		return reply(value, err)
	}

	if q.Get("domain") == "interpretation" {
		if len(array(q.Get("numbers"))) > 0 || len(array(q.Get("missing"))) > 0 {
			q = cloneObject(q)
		}
		restored, err := j.DecodeSpecialNumbers(q, array(q.Get("numbers")))
		if err != nil {
			return reply(nil, err)
		}
		if q.Get("op") == "hash" {
			e.definitionsMu.Lock()
			defer e.definitionsMu.Unlock()
		}
		var value any
		if q.Get("op") == "hash" {
			value, err = e.hashDefinition(object(restored))
		} else {
			value, err = interpretationRequest(object(restored))
		}
		result := reply(value, err)
		var syntax syntaxFailure
		if errors.As(err, &syntax) {
			object(result.Get("error")).Set("syntax", syntax.raw)
		}
		missing := []any{}
		safe, numbers := j.EncodeSpecialNumbers(compatibleValue(result, nil, &missing))
		object(safe).Set("numbers", numbers)
		object(safe).Set("missing", missing)
		return object(safe)
	}
	if q.Get("domain") == "definitions" {
		value, err := e.DefinitionRequest(q)
		return reply(value, err)
	}
	handle := text(q.Get("handle"))
	root, err := filepath.Abs(text(q.Get("directory")))
	if err != nil {
		return reply(nil, err)
	}
	e.mu.Lock()
	o := e.owners[handle]
	if o == nil {
		o = &owner{id: uuid()}
		o.files = newFiles(root, o.schedule)
		e.owners[handle] = o
	}
	e.mu.Unlock()
	o.mu.Lock()
	defer o.mu.Unlock()
	f := o.files
	if root != f.Root {
		return reply(nil, errors.New("Playbook handle directory changed"))
	}
	if previous := text(q.Get("owner")); previous != "" && previous != o.id {
		o.inventoryRequired = true
		// No operation has run on this owner yet. Ask Core for its full guard
		// once; normal requests carry only the owner token and delta acknowledgement.
		return j.New("owner", o.id, "restoreInventory", true)
	}
	if o.inventoryRequired && !q.Has("inventory") {
		return j.New("owner", o.id, "restoreInventory", true)
	}
	respond := func(value any, err error) *Object {
		result := reply(value, err)
		result.Set("owner", o.id)
		result.Set("inventory", f.inventoryChanges())
		return result
	}
	if !o.inventoryRestored {
		if q.Has("inventory") {
			if err := f.restoreInventory(object(q.Get("inventory"))); err != nil {
				return respond(nil, err)
			}
		}
		o.inventoryRestored = true
	}
	o.inventoryRequired = false
	if q.Has("inventoryRevision") {
		f.inventoryTransport = true
	}
	f.acknowledgeInventory(number(q.Get("inventoryRevision")))
	operation := text(q.Get("op"))
	completed, err := f.adoptRetained(array(q.Get("retained")))
	if err != nil {
		return respond(nil, err)
	}
	if !o.restored {
		if err := f.restoreDeferred(array(q.Get("deferred"))); err != nil {
			return respond(nil, err)
		}
		o.restored = true
	}
	args := array(q.Get("args"))
	var value any
	switch operation {
	case "pendingReferences":
		value, err = f.pendingReferences()
	case "ensure":
		err = f.ensure()
	case "begin":
		err = f.begin()
	case "rollback":
		f.staging = nil
		f.prepared = false
	case "prepare":
		value, err = f.prepare(text(q.Get("id")))
	case "commit":
		prepared := object(q.Get("prepared"))
		acknowledged := false
		for _, name := range completed {
			if name == prepared.Get("name") {
				acknowledged = true
				break
			}
		}
		if acknowledged {
			f.prepared = false
		} else {
			err = f.commit(prepared)
		}
	case "flush":
		err = f.flush()
	case "close":
		o.closed = true
		if o.timer != nil {
			o.timer.Stop()
			o.timer = nil
		}
		err = f.close()
		if err == nil {
			e.mu.Lock()
			delete(e.owners, handle)
			e.mu.Unlock()
		} else {
			o.closed = false
			if f.hasRetry() {
				o.schedule()
			}
		}
	default:
		value, err = f.call(operation, args, float64(time.Now().UnixMilli()))
	}
	result := respond(value, err)
	result.Set("completed", completed)
	result.Set("deferred", f.deferredSnapshot())
	return result
}

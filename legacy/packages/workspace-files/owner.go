package workspacefiles

import (
	"crypto/rand"
	"errors"
	"sync"
	"time"

	storage "github.com/aristath/go-storage"
)

// Owner retains mutation snapshots and orders scratchpad writes through aliases.
// Only in-flight writes occupy the queue; ordinary reads never wait on it.
type Owner struct {
	mu      sync.Mutex
	writes  map[string]chan struct{}
	scratch map[string]*scratchpadPending
}

func (o *Owner) enqueue(keys []string) func() {
	o.mu.Lock()
	if o.writes == nil {
		o.writes = map[string]chan struct{}{}
	}
	previous := map[chan struct{}]bool{}
	done := make(chan struct{})
	for _, key := range keys {
		if before := o.writes[key]; before != nil {
			previous[before] = true
		}
		o.writes[key] = done
	}
	o.mu.Unlock()
	for before := range previous {
		<-before
	}
	return func() {
		o.mu.Lock()
		for _, key := range keys {
			if o.writes[key] == done {
				delete(o.writes, key)
			}
		}
		close(done)
		o.mu.Unlock()
	}
}

func (o *Owner) Call(q Request) (any, error) {
	if q.Domain == "scratchpad" {
		if q.Op == "write" || q.Op == "write-json" {
			return o.writeScratchpad(q)
		}
		return runScratchpad(q)
	}
	if q.Op == "list" {
		return o.List(Workspace{q.Root, q.UserID}, q.Path)
	}
	if q.Op != "rename" && q.Op != "delete" {
		return Run(q)
	}
	q.Action = q.Op
	w := Workspace{q.Root, q.UserID}
	before, err := w.prepareMutation(q)
	if err != nil {
		return nil, err
	}
	q.Before = before
	return w.mutate(q)
}

func (o *Owner) writeScratchpad(q Request) (any, error) {
	if q.Invocation == "" {
		q.Invocation = rand.Text()
	}
	for {
		value, plan, err := o.stepScratchpad(q, false)
		if plan != nil && err == nil {
			q.Before, q.Recovering = plan, false
			continue
		}
		var pending scratchpadPublished
		if !errors.As(err, &pending) {
			return value, err
		}
		q.Recovering = true
		time.Sleep(250 * time.Millisecond)
	}
}

// Write moves the byte write out of the application adapter. Authorization and
// parent preparation happen before any bytes are published.
func (o *Owner) Write(w Workspace, path string, content []byte, create bool) (Entry, error) {
	target, err := w.PrepareWrite(path)
	if err != nil {
		return Entry{}, err
	}
	write := storage.WriteContents
	if create {
		write = storage.CreateFile
	}
	if _, err := write(target["absolutePath"], content, 0666); err != nil {
		return Entry{}, err
	}
	resolved, err := w.resolve(path, false, false)
	if err != nil {
		return Entry{}, err
	}
	return entry(resolved.relative, resolved.absolute)
}

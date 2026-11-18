package sounds

import (
	"context"
	"path/filepath"
	"sync"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Application retains the positive observations previously held by the Node
// adapter. All callers share this owner; rendering never holds its state lock.
type Application struct {
	mu                sync.Mutex
	states, libraries *j.Object
}

func NewApplication() *Application {
	return &Application{states: j.New(), libraries: j.New()}
}

func (a *Application) observeLocked(value *j.Object) {
	for _, key := range obj(value.Get("states")).Keys() {
		incoming := stateFrom(obj(obj(value.Get("states")).Get(key)))
		if incoming == nil {
			continue
		}
		previous := stateFrom(obj(a.states.Get(key)))
		if previous != nil {
			incoming.Path, incoming.Target = previous.Path, previous.Target
			incoming.Known = incoming.Known || previous.Known
			if previous.Directory != nil && (incoming.Directory == nil || len(previous.Directory.Path) >= len(incoming.Directory.Path)) {
				incoming.Directory = previous.Directory
			}
		}
		a.states.Set(key, incoming.value())
	}
	for _, key := range obj(value.Get("libraries")).Keys() {
		if !a.libraries.Has(key) {
			a.libraries.Set(key, j.Clone(obj(value.Get("libraries")).Get(key)))
		}
	}
}

func (a *Application) Observe(value *j.Object) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.observeLocked(value)
}

func (a *Application) Checkpoint() *j.Object {
	a.mu.Lock()
	defer a.mu.Unlock()
	return obj(j.Clone(j.New("states", a.states, "libraries", a.libraries)))
}

func (a *Application) Call(ctx context.Context, request *j.Object) *j.Object {
	q := request.Copy()
	user, library := str(q.Get("userDir")), str(q.Get("libraryRoot"))
	a.mu.Lock()
	if state := a.states.Get(user); state != nil {
		q.Set("state", j.Clone(state))
	}
	if state := a.libraries.Get(library); state != nil {
		q.Set("libraryState", j.Clone(state))
	}
	a.mu.Unlock()
	reply := Run(ctx, q)
	state := obj(reply.Get("state"))
	if state != nil || reply.Get("library") != nil {
		a.mu.Lock()
		states, libraries := j.New(), j.New()
		if state != nil {
			states.Set(filepath.Dir(str(state.Get("path"))), state)
		}
		if reply.Get("library") != nil {
			libraries.Set(str(reply.Get("libraryRoot")), reply.Get("library"))
		}
		a.observeLocked(j.New("states", states, "libraries", libraries))
		a.mu.Unlock()
	}
	return reply
}

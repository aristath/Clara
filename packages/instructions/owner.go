package instructions

import (
	"sync"
	"time"
)

// Owner serializes skill changes through recovery while unrelated reads and
// skill edits continue. The existing Store remains the discovery/cache owner.
type Owner struct {
	mu     sync.Mutex
	writes map[string]*sync.Mutex
}

func recoverRequest(q Request) Reply {
	for {
		reply := Run(q)
		if reply.Error == "" || !reply.Retryable && !reply.Published {
			return reply
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func (o *Owner) Call(q Request) Reply {
	if q.Op != "save-skill" && q.Op != "delete-skill" && q.Op != "reset-skill" {
		return Run(q)
	}
	id, err := SanitizeID(q.ID)
	if err != nil {
		return Reply{Error: err.Error()}
	}
	q.ID = id
	key := q.CoreRoot + "\x00" + q.OverlayRoot + "\x00" + id
	o.mu.Lock()
	if o.writes == nil {
		o.writes = map[string]*sync.Mutex{}
	}
	if o.writes[key] == nil {
		o.writes[key] = &sync.Mutex{}
	}
	lock := o.writes[key]
	o.mu.Unlock()
	lock.Lock()
	defer lock.Unlock()
	preparation := q
	preparation.Op = "prepare-write"
	reply := recoverRequest(preparation)
	if reply.Error != "" {
		return reply
	}
	q.Storage = reply.Result.([]storageRoot)
	return recoverRequest(q)
}

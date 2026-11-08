package domains

import (
	"fmt"
	"sort"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Volatile busy facts share the lifetime of their actual native work. Remaining
// device/playbook consumers keep their local facts until those owners move.
func (h *Handler) beginAgentWork(kind, id string) func() {
	h.agentWorkMu.Lock()
	if h.agentWork == nil {
		h.agentWork = map[string]*j.Object{}
	}
	h.agentWorkSeq++
	key := fmt.Sprintf("%s:%s:%d", kind, id, h.agentWorkSeq)
	h.agentWork[key] = j.New("kind", kind, "id", id, "startedAt", float64(time.Now().UnixMilli()))
	h.agentWorkMu.Unlock()
	h.notifyAgentWork()
	var once sync.Once
	return func() {
		once.Do(func() {
			h.agentWorkMu.Lock()
			delete(h.agentWork, key)
			h.agentWorkMu.Unlock()
			h.notifyAgentWork()
		})
	}
}

func (h *Handler) nativeAgentWork() []any {
	h.agentWorkMu.Lock()
	work := []any{}
	for _, item := range h.agentWork {
		work = append(work, item.Copy())
	}
	h.agentWorkMu.Unlock()
	sort.SliceStable(work, func(a, b int) bool {
		return contextNumber(objectValue(work[a]).Get("startedAt")) < contextNumber(objectValue(work[b]).Get("startedAt"))
	})
	return work
}

func (h *Handler) notifyAgentWork() {
	if h.effect != nil {
		// Wakeups contain no state. A missing observer cannot hold a model or
		// prevent its cleanup; existing busy consumers also recheck on wake.
		go func() { _, _ = h.contextProvider(h.done, h.defaultUser, "agent-work-change", nil) }()
	}
}

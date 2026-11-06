package automations

import storage "github.com/aristath/go-storage"

// Checkpoint carries existing store identities through the application's
// observation handoff. It adds no persisted format or independent store.
func (e *Engine) Checkpoint() storage.DirectoryObservations {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.guards.Snapshot()
}

func (e *Engine) Observe(guards storage.DirectoryObservations) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.guards.Restore(guards)
}

func (e *Engine) KnownRecords() map[string]map[string]bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	result := map[string]map[string]bool{}
	for root, paths := range e.known {
		result[root] = map[string]bool{}
		for path := range paths {
			result[root][path] = true
		}
	}
	return result
}

func (e *Engine) ObserveRecords(records map[string]map[string]bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for root, paths := range records {
		if e.known[root] == nil {
			e.known[root] = map[string]bool{}
		}
		for path := range paths {
			if recordPathPattern.MatchString(path) {
				e.known[root][path] = true
			}
		}
	}
}

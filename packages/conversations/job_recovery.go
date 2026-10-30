package conversations

import "slices"

// Go owns these guards. The JS host retains only their deltas in memory so a
// worker restart cannot turn accepted work into an authoritative absence.
func (f *jobFiles) remember(row *Object) {
	id := str(row.Get("id"))
	f.known[id] = row
	if !jobPending(row) {
		f.forgetRetained(id)
		return
	}
	owner := New()
	for _, key := range []string{"sessionId", "runId", "parentJobId"} {
		if obj(row.Get("owner")).Has(key) {
			owner.Set(key, obj(row.Get("owner")).Get(key))
		}
	}
	guard := New("id", id, "callKey", row.Get("callKey"), "status", row.Get("status"), "owner", owner)
	if string(Encode(f.retained[id])) != string(Encode(guard)) {
		f.retained[id] = guard
		f.retainedChanges.Set(id, guard)
	}
}
func (f *jobFiles) forgetRetained(id string) {
	if _, exists := f.retained[id]; exists {
		delete(f.retained, id)
		f.retainedChanges.Set(id, nil)
	}
}
func (f *jobFiles) restore(guards []any, allocation float64) error {
	for _, v := range guards {
		guard := obj(v)
		f.retained[str(guard.Get("id"))] = guard
	}
	f.allocation = max(f.allocation, allocation)
	if err := f.load(); err != nil {
		return err
	}
	for _, v := range guards {
		guard := obj(v)
		id := str(guard.Get("id"))
		if row := f.known[id]; row != nil && row.Has("revision") {
			f.remember(row)
			continue
		}
		if _, exists := f.owners[id]; !exists {
			f.ids = append(f.ids, id)
		}
		f.owners[id] = str(obj(guard.Get("owner")).Get("sessionId"))
		f.known[id] = guard
		f.active[id] = true
		f.calls[str(guard.Get("callKey"))] = id
		f.unreadable[id] = true
	}
	f.restored = true
	f.safety()
	return nil
}

// A lost acknowledgement can leave a host guard for a child already handed off
// into its parent. Recheck that receipt after restart and after source repair.
func (f *jobFiles) reconcileRetained() {
	for id := range f.unreadable {
		guard := f.known[id]
		if guard == nil || guard.Has("revision") {
			continue
		}
		parent := str(obj(guard.Get("owner")).Get("parentJobId"))
		if parent == "" {
			continue
		}
		calls, err := (&jobStore{files: f}).completedCalls(parent)
		if err != nil {
			continue
		}
		for _, call := range calls {
			if obj(call).Get("id") != id || !jobTerminal(obj(call)) {
				continue
			}
			f.forgetRetained(id)
			delete(f.known, id)
			delete(f.owners, id)
			delete(f.active, id)
			delete(f.calls, str(guard.Get("callKey")))
			delete(f.unreadable, id)
			f.ids = slices.DeleteFunc(f.ids, func(key string) bool { return key == id })
			break
		}
	}
	f.safety()
}

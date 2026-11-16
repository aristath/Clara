package conversations

import (
	"maps"
	"path/filepath"
	"slices"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// JobCall uses the same inventory and recovery observations as Call, without
// copying the full owner checkpoint into each internal job read or mutation.
// The application restores surviving observations before entering this owner.
func (o *Owner) JobCall(request *Object) *Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.jobCallLocked(request)
}

func (o *Owner) jobCallLocked(request *Object) *Object {
	reply := o.callLocked(request.Copy().Merge(New("op", "job")), nil, true)
	if reply.Has("error") {
		return reply.Copy().Merge(New("storage", true))
	}
	result := obj(reply.Get("value"))
	// Store lookups return a typed nil object for an absent row. Preserve its
	// JSON null meaning for native callers comparing the unboxed value.
	if value, ok := result.Get("value").(*Object); ok && value == nil {
		result.Set("value", nil)
	}
	return result
}

// PendingJobHistory collects one consistent snapshot of pending jobs and their
// accepted child references. Nil roots selects every profile already observed
// by this owner. Callers must retain history when any source fails.
func (o *Owner) PendingJobHistory(roots []string) ([]any, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	protected, seen := []any{}, map[string]bool{}
	err := o.pendingJobs(roots, func(job *Object) {
		owner := obj(job.Get("owner"))
		ids := append([]any{job.Get("id"), owner.Get("runId"), owner.Get("parentJobId")}, arr(job.Get("callOutcomeIds"))...)
		for _, value := range ids {
			if id := str(value); id != "" && !seen[id] {
				protected, seen[id] = append(protected, id), true
			}
		}
	})
	return protected, err
}

// Dormant completion notices stay in canonical history until a conversation
// consumes them. They own no execution, and must not prevent an idle handover.
// Missing inventories and notices with active deliveries still block drain.
func (o *Owner) HasPendingExecution() (bool, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	pending := false
	err := o.pendingJobs(nil, func(job *Object) {
		event := obj(job.Get("event"))
		dormant := job.Get("name") == completionNotice && job.Get("status") == "pending" &&
			slices.Contains([]any{"resume", "failure"}, event.Get("kind")) && slices.Contains([]any{"queued", "done"}, event.Get("status")) &&
			len(arr(job.Get("resources"))) == 0 && len(arr(job.Get("dependencies"))) == 0 && len(arr(job.Get("external"))) == 0
		pending = pending || !dormant
	})
	return pending, err
}

// Caller holds o.mu. Complete the same guarded inventory for retention and drain.
func (o *Owner) pendingJobs(roots []string, visit func(*Object)) error {
	if roots == nil {
		roots = o.jobs.Keys()
	}
	for _, root := range roots {
		query := func(method string, args ...any) (any, error) {
			reply := o.jobCallLocked(New("root", root, "method", method, "args", args, "now", float64(time.Now().UnixMilli())))
			if reply.Has("error") {
				return nil, jobStorage(str(reply.Get("error")))
			}
			return reply.Get("value"), nil
		}
		value, err := query("files.list", []any{"queued", "running", "pending"})
		if err != nil {
			return err
		}
		jobs, ok := value.([]any)
		if !ok {
			return jobStorage("Pending tool-job inventory is unavailable")
		}
		for _, value := range jobs {
			visit(obj(value))
		}
		if _, err := query("files.requireInventory"); err != nil {
			return err
		}
	}
	return nil
}

// Accepted action guards travel with the existing opaque owner checkpoint.
// Restoring a writer must not turn missing known work into an empty inventory.
func (o *Owner) observeJobs(checkpoint *Object) {
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	incoming := obj(checkpoint.Get("jobs"))
	for _, root := range incoming.Keys() {
		state, known := obj(incoming.Get(root)), obj(o.jobs.Get(root))
		// A loaded native inventory is current. An unopened profile can still
		// need a newer observation after another profile has begun using Core.
		if f := jobEngines[root]; f != nil && f.restored {
			// Opening an inventory says nothing about returned effects. Their
			// independent clock must still admit a delayed accepted outcome.
			if num(state.Get("outcomeVersion")) > num(known.Get("outcomeVersion")) {
				if o.jobs == nil {
					o.jobs = New()
				}
				next := known.Copy().Merge(New("outcomeVersion", state.Get("outcomeVersion"), "version", max(num(known.Get("version")), num(state.Get("version")))))
				if state.Has("outcomes") {
					next.Set("outcomes", clone(state.Get("outcomes")))
				} else {
					next.Del("outcomes")
				}
				o.jobs.Set(root, next)
				o.version = max(o.version, uint64(num(checkpoint.Get("version"))))
			}
			continue
		}
		if known != nil && num(state.Get("version")) <= num(known.Get("version")) {
			continue
		}
		if o.jobs == nil {
			o.jobs = New()
		}
		o.jobs.Set(root, clone(state))
		o.version = max(o.version, uint64(num(checkpoint.Get("version"))))
	}
}

func (o *Owner) restoreJobs(q *Object) {
	if q.Get("op") != "job" || q.Has("retained") {
		return
	}
	root, err := filepath.Abs(str(q.Get("root")))
	if err != nil {
		return
	}
	if state := obj(o.jobs.Get(root)); state != nil {
		q.Set("retained", clone(state.Get("retained")))
		q.Set("allocation", state.Get("allocation"))
	}
}

func (o *Owner) captureJobs(q *Object) {
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	changed := false
	nextVersion := o.version + 1
	remember := func(root string, state *Object) {
		// Returned outcomes change only through retainJobOutcome. Avoid copying
		// and comparing their potentially large bodies on every inventory read.
		if j.DeepEqual(obj(o.jobs.Get(root)).Without("version", "outcomes", "outcomeVersion"), state.Without("outcomes", "outcomeVersion")) {
			return
		}
		if o.jobs == nil {
			o.jobs = New()
		}
		o.jobs.Set(root, state.Copy().Merge(New("version", float64(nextVersion))))
		changed = true
	}
	roots := o.jobs.Keys()
	if q.Get("op") == "job" {
		if q.Get("method") == "close" && str(q.Get("root")) == "" {
			for _, root := range roots {
				remember(root, obj(o.jobs.Get(root)).Without("version").Merge(New("retained", []any{})))
			}
		} else if root, err := filepath.Abs(str(q.Get("root"))); err == nil && str(q.Get("root")) != "" {
			if q.Get("method") == "close" {
				if o.jobs.Has(root) {
					remember(root, obj(o.jobs.Get(root)).Without("version").Merge(New("retained", []any{})))
				}
			} else if !slices.Contains(roots, root) {
				roots = append(roots, root)
			}
		}
	}
	for _, root := range roots {
		f := jobEngines[root]
		if f == nil || !f.restored && len(f.retained) == 0 {
			continue
		}
		guards := []any{}
		for _, id := range slices.Sorted(maps.Keys(f.retained)) {
			guards = append(guards, clone(f.retained[id]))
		}
		state := New("retained", guards, "allocation", f.allocation)
		if version := obj(o.jobs.Get(root)).Get("outcomeVersion"); version != nil {
			state.Set("outcomeVersion", version)
		}
		if outcomes := obj(obj(o.jobs.Get(root)).Get("outcomes")); len(outcomes.Keys()) > 0 {
			state.Set("outcomes", outcomes)
		}
		remember(root, state)
	}
	if changed {
		o.version = nextVersion
	}
}

// A returned effect awaiting its canonical write travels in the same opaque
// checkpoint as the source guards. It is never another on-disk result store.
func (o *Owner) retainJobOutcome(root, id string, outcome *Object) {
	o.mu.Lock()
	defer o.mu.Unlock()
	state := obj(o.jobs.Get(root))
	outcomes := obj(state.Get("outcomes"))
	if outcome == nil {
		if !outcomes.Has(id) {
			return
		}
		outcomes.Del(id)
		if len(outcomes.Keys()) == 0 {
			state.Del("outcomes")
		}
	} else {
		if o.jobs == nil {
			o.jobs = New()
		}
		state = o.jobs.Ensure(root)
		outcomes = state.Ensure("outcomes")
		if j.DeepEqual(outcomes.Get(id), outcome) {
			return
		}
		outcomes.Set(id, clone(outcome))
	}
	o.version++
	state.Set("version", float64(o.version))
	state.Set("outcomeVersion", float64(o.version))
}

func (o *Owner) jobOutcome(root, id string) *Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	return obj(clone(obj(obj(o.jobs.Get(root)).Get("outcomes")).Get(id)))
}

func (o *Owner) jobOutcomeIDs(root string) []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]string{}, obj(obj(o.jobs.Get(root)).Get("outcomes")).Keys()...)
}

func (o *Owner) jobOutcomeJob(root, id string) *Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	return obj(clone(obj(obj(obj(o.jobs.Get(root)).Get("outcomes")).Get(id)).Get("job")))
}

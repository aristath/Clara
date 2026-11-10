package playbooks

import (
	"errors"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Runtime is the direct Go interface to the same canonical writer used by the
// legacy pipe adapter. Only one of those owners may open a runtime directory.
type Runtime struct {
	owner                                 *owner
	inventory                             func(*Object) (*Object, error)
	inventoryRestored, inventoryPublished bool
}

// Publication retains the caller's result with its immutable canonical redo
// operation. Retrying Commit never executes the original operations again.
type Publication struct {
	Value     []any
	operation *Object
	runtime   *Runtime
}

func NewRuntime(directory string) *Runtime {
	o := &owner{}
	o.files = newFiles(directory, o.schedule)
	return &Runtime{owner: o}
}

// RetainInventory connects the existing positive directory/file guards to the
// surviving application. A nil request restores its full guard; updates are the
// same acknowledged deltas used by the worker protocol. Bind before first use.
func (r *Runtime) RetainInventory(exchange func(*Object) (*Object, error)) {
	r.inventory = exchange
}

func (r *Runtime) lock() error {
	r.owner.mu.Lock()
	if r.owner.closed {
		r.owner.mu.Unlock()
		return errors.New("Playbook runtime is closed")
	}
	if r.inventory != nil && !r.inventoryRestored {
		snapshot, err := r.inventory(nil)
		if err == nil {
			err = r.owner.files.restoreInventory(snapshot)
		}
		if err != nil {
			r.owner.mu.Unlock()
			return storageError("Playbook inventory restoration remains unavailable", err)
		}
		r.owner.files.inventoryTransport = true
		r.inventoryRestored = true
	}
	return nil
}

func (r *Runtime) unlock() error {
	defer r.owner.mu.Unlock()
	f := r.owner.files
	if r.inventory == nil {
		f.metadataChanges = nil
		return nil
	}
	if !r.inventoryPublished || len(f.metadataChanges) > 0 {
		changes := f.inventoryChanges()
		if _, err := r.inventory(changes); err != nil {
			return storageError("Playbook inventory publication remains unavailable", err)
		}
		f.acknowledgeInventory(number(changes.Get("revision")))
		r.inventoryPublished = true
	}
	return nil
}

// Read keeps healthy reads independent of an unrelated pending publication.
func (r *Runtime) Read(method string, args ...any) (value any, err error) {
	switch method {
	case "pendingReferences", "getWorkItem", "getActiveWorkItemForSchedule", "getActiveWorkItemForPlaybook", "getActiveWorkItemByDedupeKey", "hasRunningWorkItems", "listRunningWorkItems", "listWorkItems", "getPlaybookRun", "listPlaybookRuns", "listActivePlaybookRuns", "getPlaybookRunStep", "listPlaybookRunSteps", "listPlaybookRunEvents", "getPlaybookStepOutput", "getPlaybookRunOutput":
	default:
		return nil, errors.New("Unknown playbook runtime read")
	}
	if err := r.lock(); err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, r.unlock()) }()
	if method == "pendingReferences" {
		return r.owner.files.pendingReferences()
	}
	return r.owner.files.call(method, args, float64(time.Now().UnixMilli()))
}

// Prepare the existing canonical transaction under the writer's lock. The
// physical owner retains its returned value and immutable operation while commit
// recovers; it must not rerun these calls after publication has begun.
func (r *Runtime) Prepare(operations ...any) (publication *Publication, err error) {
	if err := r.lock(); err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, r.unlock()) }()
	f, now := r.owner.files, float64(time.Now().UnixMilli())
	if err := f.begin(); err != nil {
		return nil, err
	}
	results := []any{}
	for _, entry := range operations {
		op := object(entry)
		result, err := f.call(text(op.Get("method")), array(op.Get("args")), now)
		if err != nil {
			f.staging = nil
			return nil, err
		}
		results = append(results, result)
	}
	prepared, err := f.prepare(uuid())
	if err != nil {
		return nil, err
	}
	return &Publication{Value: j.Clone(results).([]any), operation: prepared, runtime: r}, nil
}

func (r *Runtime) Commit(publication *Publication) (err error) {
	if publication == nil || publication.runtime != r {
		return errors.New("Prepared playbook publication belongs to another runtime")
	}
	if err := r.lock(); err != nil {
		return err
	}
	defer func() { err = errors.Join(err, r.unlock()) }()
	return r.owner.files.commit(publication.operation)
}

func (r *Runtime) Prune(protected []any, now float64) (value any, err error) {
	if err := r.lock(); err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, r.unlock()) }()
	return r.owner.files.prune(protected, now)
}

func (r *Runtime) Close() error {
	r.owner.mu.Lock()
	defer r.owner.mu.Unlock()
	if err := r.owner.files.close(); err != nil {
		return err
	}
	r.owner.closed = true
	if r.owner.timer != nil {
		r.owner.timer.Stop()
	}
	return nil
}

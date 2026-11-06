package workspacefiles

import (
	"encoding/json"
	"errors"
	"sync"
	"syscall"

	j "github.com/aristath/go-storage/jsonvalue"
)

type scratchpadPending struct {
	sync.Mutex
	request Request
	before  *mutationState
	release func()
}

func scratchpadPlan(before *mutationState) *j.Object {
	data, _ := json.Marshal(before)
	value, _ := j.Decode(data)
	return value.(*j.Object)
}

// RetainScratchpad restores an in-flight caller's queue position before a new
// owner admits writes. It does not publish bytes or create storage artifacts.
func (o *Owner) RetainScratchpad(q Request) {
	if q.Before == nil || q.Invocation == "" {
		return
	}
	pending := o.scratchpadPending(q)
	pending.Lock()
	defer pending.Unlock()
	if pending.release == nil {
		pending.before = q.Before
		pending.release = o.enqueue(scratchpadKeys(q.Before))
	}
}

func scratchpadKeys(before *mutationState) []string {
	keys := []string{before.Key}
	if before.Source != nil {
		keys = append(keys, "inode:"+before.Source.ID)
	}
	return keys
}

func (o *Owner) scratchpadPending(q Request) *scratchpadPending {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.scratch == nil {
		o.scratch = map[string]*scratchpadPending{}
	}
	if o.scratch[q.Invocation] == nil {
		o.scratch[q.Invocation] = &scratchpadPending{request: q}
	}
	return o.scratch[q.Invocation]
}

// The alias/inode queue spans preparation and publication. Two identical
// concurrent appends therefore never acquire the same before-offset receipt.
func (o *Owner) stepScratchpad(q Request, recursive bool) (value any, plan *mutationState, err error) {
	if q.Op != "write" && q.Op != "write-json" {
		if q.Op == "list" {
			value, err = o.ListScratchpad(q, recursive)
		} else {
			value, err = runScratchpad(q)
		}
		return
	}
	if q.Invocation == "" {
		return nil, nil, errors.New("Scratchpad write requires its invocation identity")
	}
	pending := o.scratchpadPending(q)
	pending.Lock()
	defer pending.Unlock()
	initial := pending.request
	if initial.Domain != q.Domain || initial.Root != q.Root || initial.Path != q.Path || initial.Op != q.Op || initial.Content != q.Content || (initial.Mode == "append") != (q.Mode == "append") {
		return nil, nil, errors.New("Scratchpad invocation already retains a different write")
	}
	defer func() {
		var published scratchpadPublished
		if plan != nil && err == nil || errors.As(err, &published) {
			return
		}
		if pending.release != nil {
			pending.release()
			pending.release = nil
		}
		o.mu.Lock()
		if o.scratch[q.Invocation] == pending {
			delete(o.scratch, q.Invocation)
		}
		o.mu.Unlock()
	}()
	if pending.release == nil && q.Before != nil {
		pending.before = q.Before
		pending.release = o.enqueue(scratchpadKeys(q.Before))
	}
	prepare := func(before *mutationState) (*mutationState, error) {
		preparation := q
		preparation.Op, preparation.Before = "prepare", before
		if q.Op == "write-json" {
			preparation.Mode = "overwrite"
		}
		result, err := runScratchpad(preparation)
		if err != nil {
			return nil, err
		}
		var state mutationState
		err = json.Unmarshal(j.Encode(result), &state)
		return &state, err
	}
	reserve := func(parent *mutationState) error {
		for {
			before, e := prepare(parent)
			if e != nil {
				return e
			}
			parent = &mutationState{Root: before.Root}
			release := o.enqueue(scratchpadKeys(before))
			current, e := prepare(parent)
			if e != nil {
				release()
				return e
			}
			if before.Key != current.Key || !sameFile(before.Source, current.Source) && (before.Source != nil || current.Source != nil) {
				release()
				continue
			}
			pending.before, pending.release = current, release
			return nil
		}
	}
	if pending.release == nil {
		if err := reserve(nil); err != nil {
			return nil, nil, err
		}
	}
	if q.Before == nil {
		return nil, pending.before, nil
	}
	q.Before = pending.before
	value, err = runScratchpad(q)
	if result, ok := value.(*j.Object); ok && result.Get("retry") == true {
		// No content was written. Retain the original parent while capturing
		// an externally edited file for the caller's next publication attempt.
		parent := &mutationState{Root: pending.before.Root}
		pending.release()
		pending.release = nil
		err = reserve(parent)
		return nil, pending.before, err
	}
	return value, nil, err
}

// ScratchpadStep returns only data. Callers retain plan before requesting bytes
// to be published; reconnecting reuses that canonical receipt rather than a new
// append. Pending queue entries disappear when the operation settles.
func (o *Owner) ScratchpadStep(q Request, recursive bool) *j.Object {
	value, plan, err := o.stepScratchpad(q, recursive)
	result := j.New("result", value)
	if plan != nil && err == nil {
		result.Set("plan", scratchpadPlan(plan))
	}
	var syntax scratchpadSyntax
	if errors.As(err, &syntax) {
		result.Set("syntax", syntax.raw)
	} else if err != nil {
		result.Set("error", err.Error())
		var errno syscall.Errno
		if errors.As(err, &errno) {
			result.Set("errno", -int(errno))
		}
		var pending scratchpadPublished
		if errors.As(err, &pending) {
			result.Set("published", true)
			result.Set("retryable", true)
		}
	}
	return result
}

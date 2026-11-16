package identity

import "sync"

type identityCall struct {
	sync.Mutex
	key      string
	turn     *pendingWrite
	plan     *Plan
	plans    []*Plan
	warnings []string
	finished bool
}

func (o *Owner) call(q Request) (*identityCall, Reply) {
	key, reply := writeKey(q)
	if reply.Error != "" {
		return nil, reply
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.calls == nil {
		o.calls = map[string]*identityCall{}
	}
	call := o.calls[q.CallID]
	if call == nil {
		call = &identityCall{key: key, turn: o.enqueueLocked(key), plan: q.Plan, plans: q.Plans}
		o.calls[q.CallID] = call
	}
	if call.key != key {
		return nil, Reply{Error: "Identity invocation belongs to a different profile"}
	}
	return call, Reply{}
}

// Retain restores a surviving caller's prepared revision and queue position
// before new writes are admitted. The canonical revision remains its receipt.
func (o *Owner) Retain(q Request) Reply {
	if q.CallID == "" || q.Plan == nil && len(q.Plans) == 0 {
		return Reply{}
	}
	_, reply := o.call(q)
	return reply
}

// Step keeps a tool/seed write in the same SOUL-owner queue as editor saves,
// while its caller retains the prepared revision across an owner replacement.
func (o *Owner) Step(q Request) Reply {
	if q.CallID == "" {
		return Reply{Error: "Identity write requires its invocation identity"}
	}
	if q.Op == "publish" && q.Plan == nil && len(q.Plans) == 0 {
		return Reply{Error: "An identity publication requires its prepared revision"}
	}
	call, reply := o.call(q)
	if reply.Error != "" {
		return reply
	}
	call.Lock()
	defer call.Unlock()
	if call.finished {
		// An already dispatched retry may have been waiting on this call's
		// lock when it settled. Confirm its revision rather than enqueue again.
		if q.Op == "publish" {
			q.Plan, q.Recovering = call.plan, true
			return publishIdentityPlans(q, call.plans)
		}
		return Reply{Plan: call.plan, Warnings: call.warnings}
	}
	if previous := call.turn.previous; previous != nil {
		select {
		case <-previous.done:
		default:
			select {
			case <-previous.done:
			case <-previous.recovery:
				call.turn.markRecovery()
				return Reply{Error: "An earlier identity write is recovering; this edit remains queued", Retryable: true}
			}
		}
	}
	if call.plan == nil && len(call.plans) == 0 {
		preparation := q
		preparation.Op = "prepare"
		reply = Run(preparation)
		call.warnings = append(call.warnings, reply.Warnings...)
		if reply.Error == "" {
			call.plan = reply.Result.(*Plan)
		}
	}
	if reply.Error == "" {
		if q.Op != "publish" {
			return Reply{Plan: call.plan, Warnings: call.warnings}
		}
		q.Plan = call.plan
		reply = publishIdentityPlans(q, call.plans)
		call.warnings = append(call.warnings, reply.Warnings...)
	}
	reply.Warnings = call.warnings
	if reply.Retryable || reply.Published && reply.Error != "" {
		call.turn.markRecovery()
		return reply
	}
	call.finished = true
	o.finish(call.key, call.turn)
	o.mu.Lock()
	if o.calls[q.CallID] == call {
		delete(o.calls, q.CallID)
	}
	o.mu.Unlock()
	return reply
}

func publishIdentityPlans(q Request, plans []*Plan) Reply {
	if len(plans) == 0 {
		return Run(q)
	}
	results := []any{}
	warnings := []string{}
	for _, plan := range plans {
		q.Plan = plan
		reply := Run(q)
		warnings = append(warnings, reply.Warnings...)
		if reply.Error != "" {
			return reply
		}
		results = append(results, reply.Result)
	}
	return Reply{Result: results, Warnings: warnings}
}

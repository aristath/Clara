package identity

import (
	"sync"
	"time"
)

// Owner keeps an editor save together with tool, restore and seed writes for
// the same SOUL owner. An unavailable profile does not block other owners.
type Owner struct {
	mu     sync.Mutex
	writes map[string]*pendingWrite
	calls  map[string]*identityCall
}

type pendingWrite struct {
	done     chan struct{}
	recovery chan struct{}
	previous *pendingWrite
	once     sync.Once
}

func (p *pendingWrite) markRecovery() { p.once.Do(func() { close(p.recovery) }) }

func writeKey(q Request) (string, Reply) {
	owner := Run(Request{Op: "owner", UsersRoot: q.UsersRoot, User: q.User, DefaultUser: q.DefaultUser, Target: "soul"})
	if owner.Error != "" {
		return "", owner
	}
	return q.UsersRoot + "\x00" + owner.Result.(string), Reply{}
}

func (o *Owner) enqueue(q Request) (string, *pendingWrite, Reply) {
	key, reply := writeKey(q)
	if reply.Error != "" {
		return "", nil, reply
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	return key, o.enqueueLocked(key), Reply{}
}

func (o *Owner) enqueueLocked(key string) *pendingWrite {
	if o.writes == nil {
		o.writes = map[string]*pendingWrite{}
	}
	pending := &pendingWrite{done: make(chan struct{}), recovery: make(chan struct{}), previous: o.writes[key]}
	o.writes[key] = pending
	return pending
}

func (o *Owner) finish(key string, pending *pendingWrite) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.writes[key] == pending {
		delete(o.writes, key)
	}
	close(pending.done)
}

func recoverOperation(q Request, deferred func()) Reply {
	reported := false
	for {
		reply := Run(q)
		if reply.Error == "" || !reply.Retryable && !reply.Published {
			return reply
		}
		if !reported && deferred != nil {
			deferred()
		}
		reported = true
		q.Recovering = true
		time.Sleep(250 * time.Millisecond)
	}
}

func (o *Owner) Mutate(q Request, mutations []Request, retain func([]*Plan) error) Reply {
	key, pending, reply := o.enqueue(q)
	if reply.Error != "" {
		return reply
	}
	defer o.finish(key, pending)
	var once sync.Once
	markDeferred := func() {
		once.Do(func() {
			pending.markRecovery()
		})
	}
	if previous := pending.previous; previous != nil {
		select {
		case <-previous.done:
		case <-previous.recovery:
			markDeferred()
			<-previous.done
		}
	}
	plans := make([]*Plan, 0, len(mutations))
	warnings := []string{}
	for _, mutation := range mutations {
		mutation.Op = "prepare"
		mutation.UsersRoot, mutation.User, mutation.DefaultUser = q.UsersRoot, q.User, q.DefaultUser
		reply := recoverOperation(mutation, markDeferred)
		warnings = append(warnings, reply.Warnings...)
		if reply.Error != "" {
			return reply
		}
		plans = append(plans, reply.Result.(*Plan))
	}
	if retain != nil {
		for retain(plans) != nil {
			markDeferred()
			time.Sleep(250 * time.Millisecond)
		}
	}
	results := []any{}
	for _, plan := range plans {
		publication := q
		publication.Op, publication.Plan = "publish", plan
		reply := recoverOperation(publication, markDeferred)
		warnings = append(warnings, reply.Warnings...)
		if reply.Error != "" {
			return reply
		}
		results = append(results, reply.Result)
	}
	return Reply{Result: results, Warnings: warnings}
}

package automations

import (
	"context"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

var userDirectory = regexp.MustCompile(`^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$`)

func userIDs(root, defaultID string) (any, error) {
	ids := []any{defaultID}
	entries, err := storage.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return ids, nil
	}
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() != defaultID && userDirectory.MatchString(entry.Name()) {
			ids = append(ids, entry.Name())
		}
	}
	return ids, nil
}

type runtimeUser struct {
	scope      *Object
	nextScan   float64
	generation uint64
}

// runtime composes the existing owners. Only calls to Core integrations cross
// the callback mailbox; timer, dispatch and recovery state stays in agenda.
type runtime struct {
	engine      *Engine
	executor    *executor
	scope       *Object
	ctx         context.Context
	scanContext context.Context
	cancelScan  context.CancelFunc
	mu          sync.Mutex
	users       map[string]*runtimeUser
	busy        map[string]bool
	pruneAt     map[string]float64
	wake        chan struct{}
	reschedule  bool
	stop        chan struct{}
	done        chan struct{}
	stopping    bool
	workers     sync.WaitGroup
}

func newRuntime(engine *Engine, scope *Object, ctx context.Context) *runtime {
	scanContext, cancelScan := context.WithCancel(ctx)
	return &runtime{scanContext: scanContext, cancelScan: cancelScan, engine: engine, executor: engine.executor, scope: scope, ctx: ctx, users: map[string]*runtimeUser{}, busy: map[string]bool{}, pruneAt: map[string]float64{}, wake: make(chan struct{}, 1), reschedule: true, stop: make(chan struct{}), done: make(chan struct{})}
}

func (r *runtime) Wake(schedule bool) {
	r.mu.Lock()
	r.reschedule = r.reschedule || schedule
	r.mu.Unlock()
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

func (r *runtime) Stop() {
	r.mu.Lock()
	if !r.stopping {
		r.stopping = true
		r.cancelScan()
		close(r.stop)
	}
	r.mu.Unlock()
}

func report(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "[automations]", err)
	}
}

func (r *runtime) launch(key string, work func() bool) bool {
	r.mu.Lock()
	if r.stopping || r.busy[key] {
		r.mu.Unlock()
		return false
	}
	r.busy[key] = true
	r.workers.Add(1)
	r.mu.Unlock()
	go func() {
		defer r.workers.Done()
		again := false
		defer func() {
			r.mu.Lock()
			delete(r.busy, key)
			r.mu.Unlock()
			if again {
				r.Wake(false)
			}
		}()
		again = work()
	}()
	return true
}

func (r *runtime) userScopes() []*Object {
	r.mu.Lock()
	defer r.mu.Unlock()
	result := []*Object{}
	for _, user := range r.users {
		result = append(result, user.scope)
	}
	return result
}

func (r *runtime) refresh() bool {
	value, err := r.engine.callbacks.action(r.scope)(r.ctx, "runtime:users", "users", newObject())
	if err != nil {
		report(err)
		return false
	}
	r.mu.Lock()
	changed := false
	for _, value := range arr(value) {
		scope := obj(value).Copy()
		scope.Set("calendarConfig", r.scope.Get("calendarConfig"))
		scope.Set("callbackScope", r.scope.Get("callbackScope"))
		key := text(scope.Get("userId"))
		if r.users[key] == nil {
			r.users[key] = &runtimeUser{scope: scope}
			changed = true
		} else {
			r.users[key].scope = scope
		}
	}
	r.mu.Unlock()
	r.Wake(changed)
	return false
}

func (r *runtime) sourceQuery(source *Object, op string, args *Object) (any, error) {
	return r.sourceQueryContext(r.ctx, source, op, args)
}

func (r *runtime) sourceQueryContext(ctx context.Context, source *Object, op string, args *Object) (any, error) {
	if source.Get("domain") == "automations" {
		op = "event" + strings.ToUpper(op[:1]) + op[1:]
		if op == "eventNextAttemptAt" {
			op = "eventNext"
		}
		if op == "eventPending" {
			args.Set("now", args.Get("at"))
		}
		if op == "eventDelivered" || op == "eventFailed" || op == "eventPrune" {
			args.Set("now", args.Get("at"))
		}
		if op == "eventEnqueue" || op == "eventDelivered" || op == "eventFailed" || op == "eventPrune" {
			return r.executor.query(ctx, source, op, args, true)
		}
		return r.engine.readCommitted(source.Copy().Merge(args).Merge(newObject("op", op)))
	}
	if r.engine.Outbox == nil {
		return nil, fmt.Errorf("Automation %s source is unavailable", text(source.Get("domain")))
	}
	return r.engine.Outbox(source, op, args)
}

func (r *runtime) sharedSources() []*Object {
	return []*Object{
		newObject("domain", "todos", "directory", r.scope.Get("todosDirectory")),
		newObject("domain", "events", "directory", r.scope.Get("eventsDirectory"), "handle", r.scope.Get("eventHandle")),
	}
}

func (r *runtime) schedule(scope *Object, at float64, generation uint64) bool {
	query := scope.Copy().Merge(newObject("op", "schedule", "now", at, "catchupMs", float64(86400000), "maxRescanMs", float64(3600000), "todosDirectory", r.scope.Get("todosDirectory"), "eventsDirectory", r.scope.Get("eventsDirectory"), "eventHandle", r.scope.Get("eventHandle")))
	value, err := r.engine.Schedule(r.scanContext, query)
	next := at + 3600000
	if err != nil {
		if storageError(err) {
			next = at + 3000
		}
		if r.scanContext.Err() == nil {
			report(err)
		}
	} else {
		plan := obj(value)
		for _, warning := range arr(plan.Get("warnings")) {
			fmt.Fprintln(os.Stderr, "[automations]", warning)
		}
		if plan.Get("nextEpochMs") != nil && num(plan.Get("nextEpochMs")) < next {
			next = num(plan.Get("nextEpochMs"))
		}
		for _, item := range arr(plan.Get("due")) {
			r.mu.Lock()
			stopping := r.stopping
			r.mu.Unlock()
			if stopping {
				break
			}
			event := obj(obj(item).Get("event"))
			source := scope.Copy()
			source.Set("domain", "automations")
			if event.Get("kind") == "todo" {
				source = r.sharedSources()[0]
			}
			if event.Get("kind") == "calendar" {
				source = r.sharedSources()[1]
			}
			has, err := r.sourceQuery(source, "has", newObject("id", event.Get("id")))
			if err == nil && has != true {
				_, err = r.sourceQuery(source, "enqueue", newObject("event", event, "createdAt", float64(time.Now().UnixMilli())))
			}
			report(err)
		}
	}
	r.mu.Lock()
	if user := r.users[text(scope.Get("userId"))]; user != nil && user.generation == generation {
		user.nextScan = next
	}
	r.mu.Unlock()
	return true
}

func (r *runtime) sources() []*Object {
	sources := []*Object{}
	users := r.userScopes()
	if len(users) == 0 {
		return sources
	}
	for _, scope := range users {
		source := scope.Copy()
		source.Set("domain", "automations")
		sources = append(sources, source)
	}
	ids, err := userIDs(text(r.scope.Get("usersDirectory")), text(r.scope.Get("defaultUserId")))
	if err != nil {
		report(err)
		return sources
	}
	r.mu.Lock()
	unknown := false
	for _, id := range arr(ids) {
		if r.users[text(id)] == nil {
			unknown = true
			break
		}
	}
	r.mu.Unlock()
	if unknown {
		r.launch("users", r.refresh)
		return sources
	}
	return append(sources, r.sharedSources()...)
}

func sourceKey(source *Object) string {
	return text(source.Get("domain")) + ":" + text(source.Get("directory"))
}

func (r *runtime) evaluate(ctx context.Context, event, source *Object) error {
	users := r.userScopes()
	if source.Get("domain") == "automations" {
		users = []*Object{source}
	}
	var all sync.WaitGroup
	errors := make(chan error, len(users))
	for _, scope := range users {
		all.Add(1)
		go func() {
			defer all.Done()
			_, err := r.executor.Evaluate(ctx, scope, event, r.engine.callbacks.action(scope))
			if err != nil {
				errors <- err
			}
		}()
	}
	all.Wait()
	close(errors)
	for err := range errors {
		return err
	}
	return nil
}

func (r *runtime) dispatch(source *Object, at float64) bool {
	value, err := r.sourceQuery(source, "pending", newObject("at", at, "limit", float64(100)))
	if err != nil {
		report(err)
		return false
	}
	more := len(arr(value)) == 100
	admitted := false
	for _, item := range arr(value) {
		r.mu.Lock()
		stopping := r.stopping
		r.mu.Unlock()
		if stopping {
			break
		}
		event := obj(obj(item).Get("event"))
		proceed := make(chan struct{})
		var release sync.Once
		signal := func() { release.Do(func() { close(proceed) }) }
		ctx := context.WithValue(r.ctx, dispatchProgress{}, signal)
		started := r.launch("event:"+sourceKey(source)+":"+text(event.Get("id")), func() bool {
			defer signal()
			err := r.evaluate(ctx, event, source)
			if err == nil {
				_, err = r.sourceQueryContext(ctx, source, "delivered", newObject("id", event.Get("id"), "at", float64(time.Now().UnixMilli())))
			}
			if err != nil {
				message := cut(trim(err.Error()), 1000)
				if message == "" {
					message = "Unknown dispatch failure"
				}
				_, saveErr := r.sourceQuery(source, "failed", newObject("id", event.Get("id"), "error", message, "at", float64(time.Now().UnixMilli())))
				report(saveErr)
				report(err)
			}
			return false
		})
		if started {
			admitted = true
			select {
			case <-proceed:
			case <-r.stop:
				return false
			}
		}
	}
	key := sourceKey(source)
	if r.scanContext.Err() != nil {
		return false
	}
	r.mu.Lock()
	prune := at >= r.pruneAt[key]
	if prune {
		r.pruneAt[key] = at + 3600000
	}
	r.mu.Unlock()
	if prune {
		_, err := r.sourceQueryContext(r.scanContext, source, "prune", newObject("at", max(float64(0), at-30*86400000)))
		report(err)
		if source.Get("domain") == "automations" {
			_, err = r.executor.query(r.scanContext, source, "runPrune", newObject("now", at), true)
			report(err)
			value, err = r.executor.query(r.scanContext, source, "filesMetadata", newObject("kind", "effects"), false)
			report(err)
			if err == nil {
				for _, item := range arr(value) {
					row := obj(item)
					if strings.HasPrefix(text(row.Get("id")), "pipe:") && row.Get("state") == "returned" && num(row.Get("createdAt")) < at-86400000 {
						_, err = r.executor.query(r.scanContext, source, "filesRemove", newObject("kind", "effects", "id", row.Get("id")), true)
						report(err)
					}
				}
			}
		}
	}
	return more && admitted
}

func (r *runtime) run() {
	defer close(r.done)
	defer r.drainAccepted()
	defer r.workers.Wait()
	refreshAt := float64(0)
	for {
		at := float64(time.Now().UnixMilli())
		if at >= refreshAt {
			refreshAt = at + 30000
			r.launch("users", r.refresh)
		}
		delay := 30000.0
		r.mu.Lock()
		reschedule := r.reschedule
		r.reschedule = false
		for id, user := range r.users {
			if reschedule {
				user.nextScan = at
				user.generation++
			}
			if user.nextScan <= at && !r.busy["schedule:"+id] {
				scope := user.scope
				generation := user.generation
				r.mu.Unlock()
				r.launch("schedule:"+id, func() bool { return r.schedule(scope, at, generation) })
				r.mu.Lock()
			}
			until := user.nextScan - at
			if until < 1 {
				until = 3000
			}
			if until < delay {
				delay = until
			}
		}
		r.mu.Unlock()
		for _, scope := range r.userScopes() {
			r.launch("recover:"+text(scope.Get("userId")), func() bool {
				report(r.executor.Recover(r.ctx, scope, r.engine.callbacks.action(scope), report))
				return false
			})
		}
		for _, source := range r.sources() {
			r.launch("source:"+sourceKey(source), func() bool { return r.dispatch(source, at) })
			next, err := r.sourceQuery(source, "nextAttemptAt", newObject())
			if err != nil {
				report(err)
				if delay > 3000 {
					delay = 3000
				}
			} else if next != nil {
				until := num(next) - at
				if until < 1 {
					until = 1
				}
				r.mu.Lock()
				busy := r.busy["source:"+sourceKey(source)]
				r.mu.Unlock()
				if busy && until < 3000 {
					until = 3000
				}
				if until < delay {
					delay = until
				}
			}
		}
		timer := time.NewTimer(time.Duration(delay) * time.Millisecond)
		select {
		case <-r.stop:
			timer.Stop()
			return
		case <-r.ctx.Done():
			timer.Stop()
			r.Stop()
			return
		case <-r.wake:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (r *runtime) drainAccepted() {
	var pending sync.WaitGroup
	for _, scope := range r.userScopes() {
		pending.Add(1)
		go func() {
			defer pending.Done()
			for _, id := range r.engine.callbacks.heldRuns(scope) {
				if r.engine.callbacks.waitHeld(r.ctx, scope, id) != nil {
					return
				}
			}
			if r.ctx.Err() == nil {
				report(r.executor.Recover(r.ctx, scope, r.engine.callbacks.action(scope), report))
			}
		}()
	}
	pending.Wait()
}

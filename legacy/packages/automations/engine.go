package automations

import (
	"context"
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	records "github.com/aristath/go-storage/records"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

type Engine struct {
	ctx         context.Context
	stop        context.CancelCauseFunc
	mu          sync.Mutex
	stores      map[string]*fileStore
	guards      storage.DirectoryObservations
	known       map[string]map[string]bool
	Todos       func(string) ([]any, error)
	Occurrences func(context.Context, *Object) (*Object, error)
	executor    *executor
	Outbox      func(*Object, string, *Object) (any, error)
	Integration func(context.Context, *Object, string, string, *Object) (any, error)
	Reconcile   func(context.Context, *Object, *Object) error
	Retain      func(context.Context, *Object) error
	runtimeMu   sync.Mutex
	runtime     *runtime
	quiesced    bool
	executing   sync.WaitGroup
}

func NewEngine() *Engine {
	ctx, stop := context.WithCancelCause(context.Background())
	e := &Engine{ctx: ctx, stop: stop, stores: map[string]*fileStore{}, guards: storage.DirectoryObservations{}, known: map[string]map[string]bool{}}
	e.executor = &executor{engine: e, active: map[string]*executionResult{}}
	return e
}
func (e *Engine) Close() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	var failures []error
	for key, f := range e.stores {
		if err := f.close(); err != nil {
			failures = append(failures, err)
		} else {
			delete(e.stores, key)
		}
	}
	return errors.Join(failures...)
}

func (e *Engine) Dispatch(input []byte) <-chan []byte {
	result := make(chan []byte, 1)
	value, err := j.Decode(input)
	if err != nil {
		result <- e.reply(nil, err, nil)
		return result
	}
	q := obj(value)
	if q == nil {
		result <- e.reply(nil, errors.New("Expected automation request"), nil)
		return result
	}
	if strings.HasPrefix(text(q.Get("op")), "execution") {
		return e.executionDispatch(q)
	}
	started := make(chan struct{})
	go func() {
		e.mu.Lock()
		close(started)
		v, err := e.run(q)
		settled := e.completions(q)
		e.mu.Unlock()
		v, err = calculateSchedule(v, err)
		result <- e.reply(v, err, settled)
	}()
	<-started
	return result
}
func (e *Engine) Run(q *Object) (any, error) {
	e.mu.Lock()
	value, err := e.run(q)
	e.mu.Unlock()
	return calculateSchedule(value, err)
}

func (e *Engine) Schedule(ctx context.Context, q *Object) (any, error) {
	value, err := e.readCommitted(q)
	if calculation, ok := value.(*scheduleCalculation); ok {
		calculation.ctx = ctx
	}
	return calculateSchedule(value, err)
}

func (e *Engine) readCommitted(q *Object) (any, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.transactionBusy(q, false) {
		return nil, unavailable("Automation transaction is busy; will retry", nil)
	}
	return e.run(q)
}

// Called with the owner lock held. Only a publication retry may pass its own
// prepared frame; native work must never observe a Core transaction in progress.
func (e *Engine) transactionBusy(q *Object, publishing bool) bool {
	root, _ := filepath.Abs(text(q.Get("directory")))
	f := e.stores[root+"\x00"+text(q.Get("handle"))]
	return f != nil && (f.stage != nil || (!publishing && f.prepared))
}
func (e *Engine) completions(q *Object) []any {
	out := []any{}
	if text(q.Get("directory")) == "" {
		return out
	}
	root, err := filepath.Abs(text(q.Get("directory")))
	if err != nil {
		return out
	}
	f := e.stores[root+"\x00"+text(q.Get("handle"))]
	if f == nil {
		return out
	}
	for name := range f.settled {
		out = append(out, name)
	}
	f.settled = map[string]bool{}
	return out
}
func (e *Engine) reply(value any, err error, settled []any) []byte {
	if settled == nil {
		settled = []any{}
	}
	reply := newObject("value", value, "settled", settled)
	if err != nil {
		code := "automation_domain"
		var sf *storageFailure
		var rf *records.Error
		var pe *os.PathError
		var errno syscall.Errno
		if errors.As(err, &sf) || errors.As(err, &rf) || errors.As(err, &pe) || errors.As(err, &errno) {
			code = "automation_storage"
		}
		causes := []any{}
		for cause := errors.Unwrap(err); cause != nil; cause = errors.Unwrap(cause) {
			causes = append(causes, cause.Error())
		}
		reply.Set("error", newObject("message", err.Error(), "code", code, "causes", causes))
	}
	return j.Encode(newObject("value", reply))
}

func (e *Engine) run(q *Object) (any, error) {
	q = q.Copy()
	for _, key := range []string{"now", "createdAt", "at", "limit"} {
		if q.Has(key) {
			q.Set(key, j.Number(q.Get(key)))
		}
	}
	op := text(q.Get("op"))
	if op == "userIds" {
		return userIDs(text(q.Get("usersDirectory")), text(q.Get("defaultUserId")))
	}
	now := float64(time.Now().UnixMilli())
	if q.Has("now") {
		now = num(q.Get("now"))
	}

	if op == "normalizeEvent" || op == "normalizeOutboxEvent" {
		v, err := normalizeEvent(obj(q.Get("event")), op == "normalizeEvent")
		return v, err
	}

	if op == "match" {
		event, err := normalizeEvent(obj(q.Get("event")), true)
		if err != nil {
			return nil, err
		}
		return matches(obj(q.Get("rule")), event), nil
	}
	if op == "render" {
		return render(text(q.Get("template")), text(q.Get("ruleName")), obj(q.Get("event"))), nil
	}
	if text(q.Get("directory")) == "" {
		return nil, errors.New("Automation directory is required")
	}
	root, err := filepath.Abs(text(q.Get("directory")))
	if err != nil {
		return nil, err
	}
	key := root + "\x00" + text(q.Get("handle"))
	f := e.stores[key]
	if f == nil {
		f = newFiles(root, e)
		e.stores[key] = f
	}
	if boolean(q.Get("established")) {
		f.established = true
	}
	// Closing releases this handle; its caller retains unpublished envelopes.
	// Do not require unavailable child collections merely to release the writer.
	if op != "close" {
		if err := f.adoptRetained(arr(q.Get("retained"))); err != nil {
			return nil, err
		}
	}
	s := &store{files: f, config: text(q.Get("calendarConfig"))}
	var value any
	switch op {
	case "evaluationPlan":
		value, err = s.evaluationPlan(obj(q.Get("event")))
	case "activityConsumer":
		value, err = s.activityConsumer(text(q.Get("eventType")))
	case "activityEnqueue":
		value, err = s.enqueueActivity(obj(q.Get("envelope")), text(q.Get("userId")))
	case "normalizeRule":
		value, err = normalizedRule(obj(q.Get("input")), obj(q.Get("current")), now, s.config)
	case "close":
		err = f.close()
		if err == nil {
			delete(e.stores, key)
		}
	case "filesChanges":
		changes := []any{}
		for _, kind := range f.changed.Keys() {
			changes = append(changes, kind)
		}
		f.changed = newObject()
		value = changes

	case "filesEnsure":
		err = f.ensure()
	case "filesRecover":
		if err = f.ensure(); err == nil {
			err = f.recover()
		}
	case "filesMetadata":
		var rows []*Object
		rows, err = f.metadata(text(q.Get("kind")), boolean(q.Get("active")))
		value = objects(rows)
	case "filesRead":
		value, err = f.read(text(q.Get("kind")), text(q.Get("id")))
	case "filesPut":
		err = f.put(text(q.Get("kind")), text(q.Get("id")), obj(q.Get("value")), arr(q.Get("separate")))
	case "filesRemove":
		err = f.remove(text(q.Get("kind")), text(q.Get("id")))
	case "filesAvailable":
		err = f.assertAvailable()
	case "filesBegin":
		err = f.ensure()
		if err == nil {
			if f.stage != nil || f.prepared {
				value = false
			} else {
				f.stage = newObject()
				value = true
			}
		}
	case "ruleStage":
		request := obj(q.Get("request"))
		action := text(request.Get("op"))
		if action != "ruleCreate" && action != "ruleUpdate" && action != "ruleArchive" && action != "ruleRestore" {
			return nil, errors.New("Expected an automation rule mutation")
		}
		if f.stage != nil || f.prepared {
			return nil, unavailable("Automation transaction is busy; publication will retry", nil)
		}
		if err = f.ensure(); err != nil {
			return nil, err
		}
		// Return the existing transaction frame and its result in one owner call.
		// Application callers can retain both before admitting publication, without
		// exposing an open staging transaction between separate requests.
		inner := q.Copy().Without("request")
		inner.Set("op", action)
		for _, field := range []string{"input", "patch", "normalized", "id", "expectedRevision"} {
			if request.Has(field) {
				inner.Set(field, request.Get(field))
			}
		}
		f.stage = newObject()
		value, err = e.run(inner)
		writes := f.stage
		f.stage = nil
		if err != nil {
			return nil, err
		}
		prepared, err := f.prepare(writes)
		if err != nil {
			return nil, err
		}
		return newObject("value", value, "prepared", prepared), nil
	case "filesAbort":
		f.stage = nil
		f.prepared = false
	case "filesPrepare":
		writes := f.stage
		f.stage = nil
		if writes == nil {
			err = errors.New("No automation transaction")
		} else {
			value, err = f.prepare(writes)
		}
	case "filesCommitPrepared":
		err = f.publishPrepared(obj(q.Get("prepared")))

	case "findRun":
		value, err = s.findRun(text(q.Get("ruleId")), text(q.Get("eventId")))
	case "rulePut":
		err = s.putRule(obj(q.Get("rule")))
	case "runPut":
		err = s.putRun(obj(q.Get("run")))
	case "ruleCreate":
		value, err = s.createNormalized(obj(q.Get("input")), obj(q.Get("normalized")), now)
	case "ruleUpdate":
		value, err = s.updateNormalized(q.Get("id"), obj(q.Get("patch")), obj(q.Get("normalized")), q.Get("expectedRevision"), now)
	case "ruleArchive", "ruleRestore":
		value, err = s.archive(q.Get("id"), q.Get("expectedRevision"), now, op == "ruleArchive")
	case "ruleGet":
		value, err = s.get("rules", q.Get("id"))
	case "ruleList":
		var rows []*Object
		rows, err = s.listRules(q.Get("archived"))
		value = objects(rows)

	case "runBegin":
		value, err = s.begin(q.Get("ruleId"), q.Get("eventId"), q.Get("payload"), now)
	case "runComplete":
		value, err = s.complete(q.Get("id"), q.Get("status"), q.Get("result"), q.Get("error"), now)
	case "runAnnotate":
		value, err = s.annotate(q.Get("id"), q.Get("result"))
	case "runDeny":
		value, err = s.deny(q.Get("id"), q.Get("actor"), now)
	case "runCancel":
		var id string
		id, err = ruleID(q.Get("id"), "automation_run_id_invalid")
		if err == nil {
			e.executor.mu.Lock()
			active := e.executor.active[executionKey(q, id)] != nil
			e.executor.mu.Unlock()
			value, err = s.cancelReceipt(id, q.Get("actor"), active, now)
			if err == nil {
				receipt := obj(value)
				value, err = s.complete(receipt.Get("runId"), "cancelled", newObject("cancellation", receipt.Get("cancellation")), nil, num(obj(receipt.Get("cancellation")).Get("at")))
			}
		}
	case "runCancelReceipt":
		value, err = s.cancelReceipt(q.Get("id"), q.Get("actor"), boolean(q.Get("active")), now)
	case "runApprove":
		value, err = s.approve(q.Get("id"), q.Get("actor"), now)
	case "runGet":
		value, err = s.get("runs", q.Get("id"))
	case "runList", "runOpen":
		value, err = s.runs(q.Get("ruleId"), fallback(q.Get("limit"), float64(100)), text(q.Get("afterId")), op == "runOpen")
	case "runPrune":
		value, err = s.prune(now)
	case "effectBegin":
		value, err = s.effectBegin(text(q.Get("runId")), text(q.Get("kind")), now)
	case "effectReturn":
		value, err = s.effectReturn(q)
	case "schedule":
		value, err = s.snapshotSchedule(q, now)
	default:
		value, err = s.outbox(op, q, now)
	}
	return value, err
}

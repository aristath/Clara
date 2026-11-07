package conversations

import (
	"errors"
	"fmt"
	"github.com/aristath/go-storage/jsonvalue"
	"math"
	"path/filepath"
	"slices"
	"syscall"
)

func runJobRequest(request *Object) (any, error) {
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	method := str(request.Get("method"))

	if method == "available" {
		restoreRoots := []any{}
		for _, root := range arr(request.Get("roots")) {
			f, err := openJobFiles(str(root))
			if err != nil {
				return New("value", false), nil
			}
			if !f.restored {
				restoreRoots = append(restoreRoots, root)
			}
		}
		if len(restoreRoots) > 0 {
			return New("value", false, "restoreRoots", restoreRoots), nil
		}
		for _, root := range arr(request.Get("roots")) {
			f, err := openJobFiles(str(root))
			if err != nil {
				return New("value", false), nil
			}
			if err = f.load(); err != nil {
				return New("value", false), nil
			}
		}
		for _, f := range jobEngines {
			f.reconcileRetained()
			if f.unsafe {
				return New("value", false), nil
			}
		}
		return New("value", true), nil
	}
	if method == "close" {
		root := str(request.Get("root"))
		if root == "" {
			clear(jobEngines)
		} else {
			path, err := filepath.Abs(root)
			if err != nil {
				return nil, err
			}
			delete(jobEngines, path)
		}
		return New("value", nil), nil
	}
	f, err := openJobFiles(str(request.Get("root")))
	if err != nil {
		return nil, err
	}
	if method == "autonomyComplete" {
		facts := arr(request.Get("args"))
		if len(facts) == 0 {
			return nil, errors.New("Autonomy completion observations are required")
		}
		idle, err := autonomyChatIdle(f.chats, obj(facts[0]))
		if err != nil || !idle {
			return New("value", nil), err
		}
	}
	if method == "followUpPlan" {
		facts := arr(request.Get("args"))
		if len(facts) == 0 {
			return nil, errors.New("Follow-up observations are required")
		}
		ready, result, err := followUpStep(f.chats, obj(facts[0]), nil)
		if err != nil || !ready {
			return New("value", result), err
		}
	}
	if method == "queuePlan" {
		facts := arr(request.Get("args"))
		if len(facts) == 0 {
			return nil, errors.New("Queue observations are required")
		}
		ready, result, err := queueStep(f.chats, obj(facts[0]), nil)
		if err != nil || !ready {
			return New("value", result), err
		}
	}
	f.now = num(request.Get("now"))
	if !f.restored && !request.Has("retained") {
		return New("restore", true), nil
	}
	guard := obj(request.Get("guard"))
	if guard == nil {
		guard = New("directories", New(), "files", New())
	}
	s := &jobStore{files: f, completed: []any{}, queueGuard: guard}
	var value any
	if !f.restored {
		err = f.restore(arr(request.Get("retained")), num(request.Get("allocation")))
	}
	if err == nil {
		f.reconcileRetained()
		if method == "toolContext" {
			facts := arr(request.Get("args"))
			if len(facts) == 0 || obj(facts[0]) == nil {
				err = errors.New("Tool result observations are required")
			} else {
				value, err = (&autonomyRequest{q: obj(facts[0]), guard: guard}).toolResults(s)
			}
			var storage *stateStorageError
			if errors.As(err, &storage) {
				err = jobStorage(err.Error())
			}
		} else {
			value, err = s.run(method, arr(request.Get("args")))
		}
	}
	reply := New("value", value, "completed", s.completed)
	if method == "workflowPlan" || method == "toolContext" {
		reply.Set("guard", guard)
	}
	if err != nil {
		reply.Set("error", err.Error())
		var storage *JobStorageError
		if errors.As(err, &storage) {
			reply.Set("storage", true)
		}
		var errno syscall.Errno
		if errors.As(err, &errno) {
			// These syscalls belong to the job ledger, not to a tool's target.
			// Keep accepted work resumable until its storage is available again.
			reply.Set("storage", true)
			reply.Set("errno", -int64(errno))
		}
	}
	return reply, nil
}
func (s *jobStore) run(method string, args []any) (any, error) {
	at := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	id := str(at(0))
	f := s.files
	switch method {
	case "schedule":
		if at(4) == true {
			current, err := f.get(str(obj(at(0)).Get("id")))
			if err != nil {
				return nil, err
			}
			// A lost admission reply may still acknowledge its original claim,
			// but closing admission cannot grant a new claim on retry.
			if !jsonvalue.DeepEqual(current, obj(at(2)).Get("after")) {
				return false, nil
			}
		}
		if at(3) == false && obj(at(0)).Get("status") == "queued" && len(arr(obj(at(0)).Get("resources"))) > 0 {
			current, err := f.get(str(obj(at(0)).Get("id")))
			if err != nil {
				return nil, err
			}
			if obj(at(2)) != nil && jsonvalue.DeepEqual(current, obj(at(2)).Get("after")) {
				return nil, jobStorage("Accepted admission is waiting for resource inventory recovery")
			}
			return false, nil
		}
		return s.schedule(obj(at(0)), obj(at(1)), obj(at(2)))
	case "runtimePlan":
		input := obj(at(0)).Copy()
		jobs, err := s.listMetadata([]any{"queued", "pending"})
		if err != nil {
			return nil, err
		}
		input.Set("jobs", jobs)
		plan := jobRuntimePlan(input, obj(at(1)))
		for _, item := range arr(plan.Get("ready")) {
			step := obj(item)
			job := obj(jobs[int(num(step.Get("index")))])
			step.Set("job", job)
			if !truth(step.Get("cancel")) {
				admission, err := s.prepareSchedule(str(job.Get("id")))
				if err != nil {
					step.Set("error", err.Error())
				} else {
					step.Set("admission", admission)
				}
			}
		}
		return plan, nil
	case "recoverJob":
		job, err := s.metadata(id)
		if err != nil {
			return nil, err
		}
		if job.Get("status") != "running" {
			return nil, nil
		}
		if truth(at(1)) {
			return s.run("requeue", []any{id})
		}
		return s.finish(id, "unknown", New("ok", false, "text", "Execution was interrupted; its external outcome is unknown. Inspect the target before repeating this action."))
	case "release":
		job, err := s.metadata(id)
		if err != nil {
			return nil, err
		}
		class := jobPolicyClass(job, obj(at(1)))
		return New("clearPoll", job == nil || jobTerminal(job), "hold", job.Get("status") == "pending" && truth(class.Get("hold"))), nil
	case "files.ensure":
		return nil, f.load()
	case "files.get":
		return f.get(id)
	case "files.list":
		return f.list(at(0), str(at(1)), truth(at(2)))
	case "files.requireInventory":
		return nil, f.requireInventory(id)
	case "files.byCall":
		if err := f.requireInventory(str(at(1))); err != nil {
			return nil, err
		}
		return f.get(f.calls[id])
	case "recoveryJobs":
		if err := f.requireInventory(str(at(1))); err != nil {
			return nil, err
		}
		rows := []any{}
		for _, key := range slices.Clone(f.ids) {
			row := f.known[key]
			owner := obj(row.Get("owner"))
			if owner.Get("runId") != at(0) || owner.Get("sessionId") != at(1) {
				continue
			}
			current, err := f.get(key)
			if err != nil {
				return nil, err
			}
			if current != nil {
				rows = append(rows, New("id", current.Get("id"), "status", current.Get("status"), "owner", current.Get("owner")))
			}
		}
		return rows, nil
	case "files.read":
		return f.read(id, str(at(1)))
	case "files.commit":
		return nil, f.commit(obj(at(0)), obj(at(1)))
	case "files.iterationIds":
		return f.iterationIDs(id)
	case "get":
		return s.get(id)
	case "getMetadata":
		return s.metadata(id)
	case "getSummary":
		return s.summary(id)
	case "getArguments":
		return s.arguments(id)
	case "getResult":
		return s.result(id)
	case "listMetadata":
		return s.listMetadata(at(0))
	case "queuePlan":
		_, result, err := queueStep(f.chats, obj(at(0)), s)
		return result, err
	case "queueRetry":
		return s.queueRetry(obj(at(0)))
	case "followUpPlan":
		_, result, err := followUpStep(f.chats, obj(at(0)), s)
		return result, err
	case "thoughtPending":
		q := obj(at(0))
		idle, err := autonomyChatIdle(f.chats, q)
		if err != nil || !idle {
			return !idle, err
		}
		_, pending, err := s.sessionWork(str(q.Get("sessionId")), math.Inf(-1))
		return pending, err
	case "autonomyComplete":
		return s.autonomyCompleted(obj(at(0)))
	case "sessionJobs":
		return s.sessionJobs(id)
	case "latestCall":
		rows, err := s.sessionJobs(str(at(1)))
		if err != nil {
			return nil, err
		}
		for i := len(rows) - 1; i >= 0; i-- {
			if obj(rows[i]).Get("callId") == id {
				return rows[i], nil
			}
		}
		return nil, nil
	case "recoveryStatus":
		row, err := s.metadata(id)
		if err != nil || row == nil {
			return nil, err
		}
		return New("status", row.Get("status")), nil
	case "list":
		rows, err := s.listMetadata(at(0))
		if err != nil {
			return nil, err
		}
		for i, v := range rows {
			rows[i], err = s.get(str(obj(v).Get("id")))
			if err != nil {
				return nil, err
			}
		}
		return rows, nil
	case "children":
		if err := f.requireInventory(str(at(1))); err != nil {
			return nil, err
		}
		rows, err := f.list(nil, str(at(1)), false)
		if err != nil {
			return nil, err
		}
		jobs := []any{}
		for _, v := range rows {
			row := obj(v)
			if obj(row.Get("owner")).Get("parentJobId") == id {
				job, err := s.get(str(row.Get("id")))
				if err != nil {
					return nil, err
				}
				jobs = append(jobs, job)
			}
		}
		calls, err := s.completedCalls(id)
		if err != nil {
			return nil, err
		}
		jobs = append(jobs, calls...)
		return slices.DeleteFunc(jobs, func(v any) bool {
			owner := obj(obj(v).Get("owner"))
			return owner.Get("parentJobId") != id || (at(1) != nil && owner.Get("sessionId") != at(1)) || (at(2) != nil && owner.Get("parentIteration") != at(2))
		}), nil
	case "create":
		return s.create(obj(at(0)))
	case "assertNotAncestor":
		return nil, s.assertNotAncestor(id, at(1))
	case "claim", "requestCancellation", "requeue":
		return s.change(id, func(row *Object) bool {
			if method == "claim" {
				if row.Get("status") != "queued" {
					return false
				}
				row.Set("status", "running")
			}
			if method == "requestCancellation" {
				row.Set("cancelRequested", true)
			}
			if method == "requeue" {
				if row.Get("status") != "running" {
					return false
				}
				row.Set("status", "queued")
			}
			row.Set("updatedAt", f.now)
			return true
		}, nil)
	case "progress":
		return s.resultChange(id, obj(at(1)), func(row *Object) bool { return row.Get("status") == "running" || row.Get("status") == "pending" })
	case "pending":
		return s.resultChange(id, obj(at(2)), func(row *Object) bool {
			if row.Get("status") != "running" && row.Get("status") != "pending" {
				return false
			}
			row.Set("status", "pending")
			row.Set("external", at(1))
			return true
		})
	case "finish":
		return s.finish(id, str(at(1)), obj(at(2)))
	case "complete":
		current, err := s.metadata(id)
		if err != nil {
			return nil, err
		}
		result := obj(at(1))
		return s.finish(id, jobResultStatus(result, truth(current.Get("cancelRequested"))), result)
	case "undelivered":
		rows, err := f.list(nil, "", true)
		if err != nil {
			return nil, err
		}
		for i, v := range rows {
			rows[i] = jobMetadata(obj(v))
		}
		return rows, nil
	case "markDelivered":
		if _, err := s.change(id, func(row *Object) bool { row.Set("deliveredAt", f.now); return true }, nil); err != nil {
			return nil, err
		}
		return nil, s.removeFinished(id)
	case "removeFinished":
		return nil, s.removeFinished(id)
	case "pruneFinished":
		return nil, s.pruneFinished()
	case "enqueueResume":
		row, err := f.get(id)
		if err != nil || row == nil {
			return nil, err
		}
		if !truth(obj(row.Get("owner")).Get("sessionId")) || (obj(row.Get("event")) != nil && obj(row.Get("event")).Get("status") != "done") {
			return nil, nil
		}
		event, err := s.newEvent(row, "resume")
		if err != nil {
			return nil, err
		}
		return s.change(id, func(next *Object) bool { next.Set("event", event); return true }, nil)
	case "readCheckpoint":
		row, err := f.read(id, str(at(1)))
		return row.Get("value"), err
	case "saveCheckpoint":
		return nil, s.saveCheckpoint(id, obj(at(1)))
	case "workflowStore":
		return s.workflowStore(obj(at(0)))
	case "workflowCancel":
		return s.workflowCancel(id)
	case "workflowStart":
		return s.workflowStart(id, obj(at(1)))
	case "workflowPlan":
		return s.workflowPlan(obj(at(0)))
	case "failures", "hasUnfinishedEvents", "claimFailures", "ackFailures", "dismissFailure", "recoverFailures", "releaseFailures":
		return s.updateEvents(method, args)
	default:
		return nil, fmt.Errorf("Unknown tool job operation %s", method)
	}
}

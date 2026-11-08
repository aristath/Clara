package playbooks

import (
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
)

// The host retains this continuation until the next transition is acknowledged.
// Repeating a transition reuses its returned integration result, not the action.
func startExecution(input *Object) (*Object, error) {
	if text(input.Get("executionId")) == "" {
		input.Set("executionId", uuid())
	}
	if cwd := text(input.Get("cwd")); cwd != "" {
		if err := ensureExecutionWorkspace(cwd); err != nil {
			return nil, err
		}
	}
	states := j.New()
	if path := text(input.Get("statePath")); path != "" {
		value, err := runStateRequest(j.New("op", "read", "path", path))
		if err != nil {
			return nil, storageError("Playbook state is unavailable: "+path, err)
		}
		states = object(value)
	}
	frame := newExecutionFrame(0, nil, array(input.Get("steps")), object(input.Get("outputs")), nil, "")
	return j.New("frames", []any{frame}, "nextFrame", 1, "nextCall", 1, "resume", coalesce(input.Get("resume"), j.New()), "states", states, "scope", input.Without("steps", "outputs", "resume"), "errors", false), nil
}
func newExecutionFrame(id int, parent *Object, steps []any, outputs *Object, items []any, path string) *Object {
	parentID := any(nil)
	control := ""
	if parent != nil {
		parentID = parent.Get("id")
		control = executionControl(parent)
	}
	return j.New("id", id, "parent", parentID, "parentControl", control, "steps", steps, "outputs", j.New().Merge(outputs), "items", items, "path", path, "index", 0, "last", "", "phase", "ready", "children", []any{})
}
func executionControl(f *Object) string {
	return fmt.Sprintf("%s:%s", j.String(f.Get("id")), j.String(f.Get("index")))
}
func executionStep(f *Object) *Object {
	steps := array(f.Get("steps"))
	i := int(number(f.Get("index")))
	if i >= len(steps) {
		return nil
	}
	return object(steps[i])
}
func executionKey(f *Object) string {
	id := text(executionStep(f).Get("id"))
	if path := text(f.Get("path")); path != "" {
		return path + "/" + id
	}
	return id
}
func executionFrame(state *Object, id any) *Object {
	for _, v := range array(state.Get("frames")) {
		f := object(v)
		if f.Get("id") == id {
			return f
		}
	}
	return nil
}
func executionChild(state, parent *Object, steps []any, outputs *Object, items []any, path string) *Object {
	id := int(number(state.Get("nextFrame")))
	state.Set("nextFrame", id+1)
	child := newExecutionFrame(id, parent, steps, outputs, items, path)
	state.Set("frames", append(array(state.Get("frames")), child))
	parent.Set("children", append(array(parent.Get("children")), child.Get("id")))
	return child
}
func executionParents(state, f *Object) []any {
	ids := []any{f.Get("id")}
	for f.Get("parent") != nil {
		f = executionFrame(state, f.Get("parent"))
		if f == nil {
			break
		}
		ids = append(ids, f.Get("id"))
	}
	return ids
}
func executionCall(state, f *Object, kind string, input *Object) (*Object, error) {
	if kind != "loop-source" {
		cached, err := beginExecutionCall(state, f)
		if err != nil || cached {
			return nil, err
		}
	}
	id := state.Get("nextCall")
	state.Set("nextCall", int(number(id))+1)
	f.Set("waiting", id)
	return j.New("kind", "call", "id", id, "parents", executionParents(state, f), "control", executionControl(f), "operation", kind, "input", input, "path", f.Get("path")), nil
}
func executionEvent(state, f, event *Object) *Object {
	if path := text(f.Get("path")); path != "" {
		event.Set("loopPath", path)
	}
	stop := []any{}
	if event.Get("type") == "node:error" {
		state.Set("errors", true)
		parent := f
		for parent.Get("parent") != nil {
			current := parent.Get("id")
			parent = executionFrame(state, parent.Get("parent"))
			if parent == nil {
				break
			}
			if parent.Get("parallel") == true {
				parent.Set("childFailed", true)
				for _, id := range array(parent.Get("children")) {
					if id != current {
						child := executionFrame(state, id)
						if child != nil && child.Get("done") != true {
							child.Set("stopEvent", true)
							stop = append(stop, id)
						}
					}
				}
			}
		}
	}
	// A parallel worker stops after its first event following another worker's error.
	for _, id := range executionParents(state, f) {
		ancestor := executionFrame(state, id)
		if ancestor.Get("stopEvent") == true {
			f.Set("phase", "leave")
			f.Set("stopped", true)
			f.Set("last", "")
			if ancestor != f {
				ancestor.Set("stopped", true)
			}
			break
		}
	}
	return j.New("kind", "event", "event", event, "stopFrames", stop)
}
func executionFailure(state, f *Object, message string) *Object {
	f.Set("stepFailed", true)
	f.Set("waiting", nil)
	f.Set("phase", "leave")
	step := executionStep(f)
	return executionEvent(state, f, j.New("type", "node:error", "id", step.Get("id"), "label", step.Get("label"), "error", message))
}
func executionSave(state *Object) error {
	path := text(object(state.Get("scope")).Get("statePath"))
	if path == "" {
		return nil
	}
	raw, err := j.Marshal(object(state.Get("states")), true)
	if err != nil {
		return err
	}
	_, err = runStateRequest(j.New("op", "write", "path", path, "text", string(raw)+"\n"))
	if err != nil {
		return storageError("Playbook state save is pending: "+path, err)
	}
	return nil
}
func executionMarker(state, f *Object, value any) error {
	if text(object(state.Get("scope")).Get("statePath")) == "" {
		return nil
	}
	states := object(state.Get("states"))
	key := executionKey(f)
	if value == nil {
		states.Del(key)
	} else {
		states.Set(key, value)
	}
	return executionSave(state)
}
func executionFinishedChildren(state, f *Object) []*Object {
	children := []*Object{}
	for _, id := range array(f.Get("children")) {
		if child := executionFrame(state, id); child != nil {
			children = append(children, child)
		}
	}
	return children
}
func executionForget(state, f *Object, finished []*Object) {
	ids := map[any]bool{}
	for _, child := range finished {
		ids[child.Get("id")] = true
	}
	frames := []any{}
	for _, v := range array(state.Get("frames")) {
		if !ids[object(v).Get("id")] {
			frames = append(frames, v)
		}
	}
	state.Set("frames", frames)
	children := []any{}
	for _, id := range array(f.Get("children")) {
		if !ids[id] {
			children = append(children, id)
		}
	}
	f.Set("children", children)
}
func executionOutput(f *Object, value string) {
	object(f.Get("outputs")).Set(text(executionStep(f).Get("id")), value)
	f.Set("last", value)
}
func executionComplete(state, f *Object, display string) *Object {
	f.Set("phase", "leave")
	step := executionStep(f)
	return executionEvent(state, f, j.New("type", "node:complete", "id", step.Get("id"), "label", step.Get("label"), "output", display))
}

// The in-process host saves returned outcomes before a timeout can retire their
// frames. The legacy transport still settles its input here before advancing.
func nextExecution(state, input *Object, checkpointed bool) (value *Object, err error) {
	// Transition input is independent of the previous native process generation.
	if control := text(input.Get("controlError")); control != "" {
		for _, v := range array(state.Get("frames")) {
			f := object(v)
			if f.Get("done") != true && executionControl(f) == control && !includes(text(f.Get("phase")), "leave", "finish") {
				f.Set("failure", input.Get("error"))
				f.Set("phase", "failure")
				f.Set("waiting", nil)
				for _, v := range array(state.Get("frames")) {
					child := object(v)
					if child == f {
						continue
					}
					for _, id := range executionParents(state, child) {
						if id == f.Get("id") {
							child.Set("done", true)
							child.Set("waiting", nil)
							break
						}
					}
				}
				break
			}
		}
	}
	if input.Has("id") {
		for _, v := range array(state.Get("frames")) {
			f := object(v)
			if f.Get("waiting") != nil && f.Get("waiting") == input.Get("id") {
				if !checkpointed {
					if err := finishExecutionCall(state, f, input); err != nil {
						return nil, err
					}
				}
				f.Set("waiting", nil)
				f.Set("returned", input.Get("value"))
				f.Set("failure", input.Get("error"))
				if input.Get("stopped") == true {
					f.Set("phase", "leave")
					f.Set("stopped", true)
					f.Set("last", "")
				}
				if input.Get("cancelled") == true {
					f.Set("failure", nil)
					f.Set("phase", "leave")
					f.Set("stopped", true)
				}
				break
			}
		}
	}
	if input.Get("aborted") == true {
		return j.New("state", state, "command", j.New("kind", "done", "cancelled", true)), nil
	}
	for {
		changed := false
		for _, v := range array(state.Get("frames")) {
			f := object(v)
			if f.Get("done") == true || f.Get("waiting") != nil {
				continue
			}
			command, e, progress := advanceExecution(state, f)
			if e != nil {
				return nil, e
			}
			if command != nil {
				return j.New("state", state, "command", command), nil
			}
			changed = changed || progress
		}
		root := executionFrame(state, float64(0))
		if root.Get("done") == true {
			if state.Get("errors") != true && text(object(state.Get("scope")).Get("statePath")) != "" {
				if _, e := runStateRequest(j.New("op", "remove", "path", object(state.Get("scope")).Get("statePath"))); e != nil {
					return nil, storageError("Playbook state cleanup is pending", e)
				}
			}
			return j.New("state", state, "command", j.New("kind", "done")), nil
		}
		if !changed {
			return j.New("state", state, "command", j.New("kind", "wait")), nil
		}
	}
}

func advanceExecution(state, f *Object) (command *Object, err error, progress bool) {
	defer func() {
		if failure := recover(); failure != nil {
			command = executionFailure(state, f, fmt.Sprint(failure))
			if syntax, ok := failure.(syntaxFailure); ok {
				command.Set("syntax", syntax.raw)
			}
			err = nil
			progress = true
		}
	}()
	step := executionStep(f)
	if step == nil {
		f.Set("done", true)
		return nil, nil, true
	}
	config := object(step.Get("config"))
	kind := text(step.Get("type"))
	phase := text(f.Get("phase"))
	outputs := object(f.Get("outputs"))
	items := array(f.Get("items"))
	scope := object(state.Get("scope"))
	if failure := text(f.Get("failure")); failure != "" {
		f.Set("failure", nil)
		return executionFailure(state, f, failure), nil, true
	}
	event := func(kind string, fields *Object) *Object {
		return executionEvent(state, f, j.New("type", kind, "id", step.Get("id"), "label", step.Get("label")).Merge(fields))
	}
	switch phase {
	case "ready":
		key := executionKey(f)
		resume := object(state.Get("resume"))
		f.Set("stepFailed", false)
		f.Set("stopped", false)
		f.Set("parallel", false)
		if saved := resume.Get(key); saved != nil {
			if kind != "condition" {
				executionOutput(f, text(saved))
				f.Set("index", int(number(f.Get("index")))+1)
				return nil, nil, true
			}
			f.Set("answer", saved)
			f.Set("resumed", true)
			f.Set("phase", "enter")
			return nil, nil, true
		}
		f.Set("resumed", false)
		if object(state.Get("states")).Get(key) == "done" && kind != "condition" {
			f.Set("index", int(number(f.Get("index")))+1)
			return nil, nil, true
		}
		if path, _, values, err := executionCheckpoint(state, f); err != nil {
			return nil, err, false
		} else if path != "" {
			if err := saveExecutionCheckpoint(path, values); err != nil {
				return nil, err, false
			}
		}
		marker := any("running")
		if len(items) > 0 && truthy(items[0]) && kind != "loop" {
			marker = items[0]
		}
		if kind != "loop" || !truthy(object(state.Get("states")).Get(key)) || object(state.Get("states")).Get(key) == "done" {
			if err := executionMarker(state, f, marker); err != nil {
				return nil, err, false
			}
		}
		f.Set("phase", "enter")
		fields := j.New()
		if summary := stepSummary(step); summary != nil {
			fields.Set("summary", summary)
		}
		return event("node:start", fields), nil, true
	case "enter":
		f.Set("phase", "body")
		return j.New("kind", "enter", "id", executionControl(f), "parent", f.Get("parentControl"), "step", step), nil, true
	case "body":
		switch kind {
		case "loop":
			f.Set("phase", "loop-source")
			if truthy(config.Get("itemsFrom")) {
				command, err := executionCall(state, f, "loop-source", j.New("path", config.Get("itemsFrom")))
				return command, err, true
			}
			if !truthy(config.Get("stepId")) {
				return executionFailure(state, f, fmt.Sprintf(`Loop "%s" must define stepId or itemsFrom`, text(step.Get("id")))), nil, true
			}
			f.Set("returned", coalesce(outputs.Get(text(config.Get("stepId"))), ""))
			return nil, nil, true
		case "until":
			f.Set("iteration", 0)
			f.Set("iterationOutputs", j.New().Merge(outputs))
			f.Set("phase", "until-next")
			return nil, nil, true
		case "condition":
			if f.Get("resumed") == true {
				executionOutput(f, text(f.Get("answer")))
				f.Set("phase", "condition-branch")
				return nil, nil, true
			}
			f.Set("phase", "condition-result")
			command, err := executionCall(state, f, "condition", j.New("question", substitute(text(config.Get("question")), pairMapFromObject(outputs), items), "context", f.Get("last")))
			return command, err, true
		default:
			f.Set("phase", "result")
			command, err := executionCall(state, f, "step", j.New("outputs", outputs, "items", items))
			return command, err, true
		}
	case "result":
		result := text(f.Get("returned"))
		if kind == "prompt" && j.Trim(result) == "" {
			return executionFailure(state, f, "Step produced no output"), nil, true
		}
		if config.Get("outputType") == "json" {
			result = normalizeOutput(result)
		}
		executionOutput(f, result)
		if kind == "magi" {
			f.Set("phase", "magi-complete")
			return event("magi:output", j.New("output", result)), nil, true
		}
		return executionComplete(state, f, result), nil, true
	case "magi-complete":
		return executionComplete(state, f, text(f.Get("last"))), nil, true
	case "condition-result":
		answer := "no"
		if yesNo(text(f.Get("returned"))) == "true" {
			answer = "yes"
		}
		executionOutput(f, answer)
		f.Set("phase", "condition-branch")
		return event("node:complete", j.New("output", answer)), nil, true
	case "condition-branch":
		branch := "no"
		if yesNo(text(f.Get("last"))) == "true" {
			branch = "yes"
		}
		executionChild(state, f, array(step.Get(branch)), outputs, items, text(f.Get("path")))
		f.Set("phase", "condition-child")
		return nil, nil, true
	case "condition-child":
		children := executionFinishedChildren(state, f)
		if len(children) == 0 || children[0].Get("done") != true {
			return nil, nil, false
		}
		child := children[0]
		f.Set("outputs", child.Get("outputs"))
		if text(child.Get("last")) != "" {
			f.Set("last", child.Get("last"))
		}
		f.Set("stepFailed", child.Get("failed") == true)
		executionForget(state, f, children)
		f.Set("phase", "leave")
		return nil, nil, true
	case "loop-source":
		list := array(parseItems(text(f.Get("returned")), text(config.Get("parseAs"))).Get("items"))
		f.Set("loopItems", list)
		concurrency := math.Max(1, number(j.Number(coalesce(config.Get("concurrency"), float64(1)))))
		parallel := concurrency != 1
		if parallel && text(scope.Get("statePath")) != "" {
			return executionFailure(state, f, fmt.Sprintf(`Loop "%s" cannot use concurrency with durable state`, text(step.Get("id")))), nil, true
		}
		start := 0
		if text(scope.Get("statePath")) != "" {
			start = loopStart(text(step.Get("id")), list, object(state.Get("states")).Get(executionKey(f)))
		}
		f.Set("parallel", parallel)
		f.Set("limit", int(math.Min(concurrency, float64(len(list)))))
		f.Set("iteration", start)
		f.Set("childFailed", false)
		results := []any{}
		if parallel {
			for range list {
				results = append(results, "")
			}
		}
		f.Set("results", results)
		f.Set("phase", "loop-next")
		return nil, nil, true
	case "loop-next":
		finished := []*Object{}
		for _, child := range executionFinishedChildren(state, f) {
			if child.Get("done") != true {
				continue
			}
			finished = append(finished, child)
			results := array(f.Get("results"))
			result := child.Get("last")
			if child.Get("failed") == true || child.Get("stopped") == true {
				f.Set("childFailed", true)
				if f.Get("parallel") == true {
					result = ""
				}
			}
			if f.Get("parallel") == true {
				results[int(number(child.Get("iteration")))] = result
			} else {
				results = append(results, result)
			}
			f.Set("results", results)
			if f.Get("parallel") != true && f.Get("childFailed") != true {
				list := array(f.Get("loopItems"))
				next := int(number(child.Get("iteration"))) + 1
				marker := any("done")
				if next < len(list) {
					marker = list[next]
				}
				if err := executionMarker(state, f, marker); err != nil {
					return nil, err, false
				}
			}
		}
		executionForget(state, f, finished)
		list := array(f.Get("loopItems"))
		next := int(number(f.Get("iteration")))
		active := len(array(f.Get("children")))
		limit := int(number(f.Get("limit")))
		if f.Get("parallel") != true {
			limit = 1
		}
		if f.Get("childFailed") != true && next < len(list) && active < limit {
			item := text(list[next])
			path := fmt.Sprintf("%s[%d]", executionKey(f), next)
			body := array(step.Get("body"))
			if text(scope.Get("statePath")) != "" {
				body = body[loopBody(body, item, path, object(state.Get("states"))):]
				if err := executionMarker(state, f, item); err != nil {
					return nil, err, false
				}
			}
			child := executionChild(state, f, body, outputs, append([]any{item}, items...), path)
			child.Set("iteration", next)
			f.Set("iteration", next+1)
			return nil, nil, true
		}
		if active > 0 {
			return nil, nil, len(finished) > 0
		}
		if next < len(list) && f.Get("childFailed") != true && limit > 0 {
			return nil, nil, true
		}
		summary := loopSummary(float64(len(list)), array(f.Get("results")))
		executionOutput(f, summary)
		if f.Get("childFailed") == true {
			return executionFailure(state, f, "Child step failed"), nil, true
		}
		return executionComplete(state, f, summary), nil, true
	case "until-next":
		iteration := int(number(f.Get("iteration")))
		if !(float64(iteration) < number(j.Number(config.Get("maxIterations")))) {
			return finishUntil(state, f, false), nil, true
		}
		path := fmt.Sprintf("%s[%d]", executionKey(f), iteration)
		executionChild(state, f, array(step.Get("body")), object(f.Get("iterationOutputs")), items, path)
		f.Set("phase", "until-child")
		return nil, nil, true
	case "until-child":
		children := executionFinishedChildren(state, f)
		if len(children) == 0 || children[0].Get("done") != true {
			return nil, nil, false
		}
		child := children[0]
		f.Set("iterationOutputs", child.Get("outputs"))
		f.Set("bodyLast", child.Get("last"))
		failed := child.Get("failed") == true
		executionForget(state, f, children)
		if failed {
			f.Set("outputs", f.Get("iterationOutputs"))
			f.Set("last", f.Get("bodyLast"))
			return executionFailure(state, f, fmt.Sprintf("Child step failed in iteration %d", int(number(f.Get("iteration")))+1)), nil, true
		}
		if truthy(config.Get("stopStepId")) {
			if untilMet(step, pairsFromObject(object(f.Get("iterationOutputs")))) {
				return finishUntil(state, f, true), nil, true
			}
			f.Set("iteration", int(number(f.Get("iteration")))+1)
			f.Set("phase", "until-next")
			return nil, nil, true
		}
		f.Set("phase", "until-result")
		command, err := executionCall(state, f, "condition", j.New("question", coalesce(config.Get("condition"), ""), "context", f.Get("bodyLast")))
		return command, err, true
	case "until-result":
		if yesNo(text(f.Get("returned"))) == "true" {
			return finishUntil(state, f, true), nil, true
		}
		f.Set("iteration", int(number(f.Get("iteration")))+1)
		f.Set("phase", "until-next")
		return nil, nil, true
	case "leave":
		f.Set("phase", "finish")
		return j.New("kind", "leave", "id", executionControl(f)), nil, true
	case "finish":
		if f.Get("stepFailed") == true || f.Get("stopped") == true {
			f.Set("failed", f.Get("stepFailed") == true)
			f.Set("done", true)
			return nil, nil, true
		}
		if text(scope.Get("runId")) != "" {
			path := executionCheckpointPath(text(scope.Get("cwd")), text(scope.Get("runId")), text(step.Get("id")), text(f.Get("path")))
			if _, err := runStateRequest(j.New("op", "remove", "path", path)); err != nil {
				return nil, storageError("Playbook checkpoint cleanup is pending", err), false
			}
		}
		marker := any("done")
		if len(items) > 0 && truthy(items[0]) {
			marker = nil
		}
		if err := executionMarker(state, f, marker); err != nil {
			return nil, err, false
		}
		f.Set("index", int(number(f.Get("index")))+1)
		f.Set("phase", "ready")
		return nil, nil, true
	}
	return nil, errors.New("Unknown execution continuation phase: " + phase), false
}
func finishUntil(state, f *Object, approved bool) *Object {
	f.Set("outputs", f.Get("iterationOutputs"))
	max := number(j.Number(object(executionStep(f).Get("config")).Get("maxIterations")))
	result, display := "approved", "Approved"
	if !approved {
		result = fmt.Sprintf("not approved after %s iterations", j.String(max))
		display = fmt.Sprintf("Not approved after %s iterations — skipping", j.String(max))
	}
	executionOutput(f, result)
	return executionComplete(state, f, display)
}
func pairsFromObject(o *Object) []any {
	out := []any{}
	for _, key := range o.Keys() {
		out = append(out, []any{key, o.Get(key)})
	}
	return out
}
func pairMapFromObject(o *Object) map[string]any { return pairMap(pairsFromObject(o)) }

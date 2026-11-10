package playbooks

import (
	"sort"

	j "github.com/aristath/go-storage/jsonvalue"
)

// RunGuard updates the existing opaque admission state. Its physical owner keeps
// that state with the handles so replacing Core cannot release useful work.
func RunGuard(state, input *Object) *Object {
	return object(compatibleValue(runGuard(state, input), nil, nil))
}

func runGuard(state, input *Object) *Object {
	if state == nil {
		state = j.New("runs", []any{}, "next", 0)
	}
	runs := array(state.Get("runs"))
	if released := array(input.Get("released")); len(released) > 0 {
		remaining := []any{}
		for _, v := range runs {
			keep := true
			for _, token := range released {
				if object(v).Get("token") == token {
					keep = false
					break
				}
			}
			if keep {
				remaining = append(remaining, v)
			}
		}
		runs = remaining
		state.Set("runs", runs)
	}
	id := input.Get("playbookId")
	var active *Object
	for _, v := range runs {
		if object(object(v).Get("run")).Get("playbookId") == id {
			active = object(v)
			break
		}
	}
	result := j.New("state", state)
	switch input.Get("op") {
	case "acquire":
		if active != nil {
			result.Set("active", active.Get("run"))
			break
		}
		token := number(state.Get("next"))
		state.Set("next", token+1)
		record := object(input.Get("run"))
		run := j.New("playbookId", id, "source", record.Get("source"), "runId", record.Get("runId"), "title", coalesce(record.Get("title"), undefined), "startedAt", coalesce(record.Get("startedAt"), input.Get("now")))
		state.Set("runs", append(runs, j.New("token", token, "run", run)))
		result.Set("token", token)
	case "release":
		remaining := []any{}
		for _, v := range runs {
			if object(v).Get("token") != input.Get("token") {
				remaining = append(remaining, v)
			}
		}
		state.Set("runs", remaining)
	case "get":
		result.Set("active", active.Get("run"))
		result.Set("token", active.Get("token"))
	case "list":
		list := []any{}
		for _, v := range runs {
			list = append(list, object(v).Get("run"))
		}
		sort.SliceStable(list, func(i, k int) bool {
			return number(j.Number(object(list[i]).Get("startedAt"))) < number(j.Number(object(list[k]).Get("startedAt")))
		})
		result.Set("runs", list)
	}
	return result
}

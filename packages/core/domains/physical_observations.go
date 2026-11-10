package domains

import (
	"math"
	"slices"
	"strings"
	"sync"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Opaque observations are still authored and interpreted by their existing Go
// owners. This surviving lifetime only retains positive guards and accepted
// continuations; it opens no application store and performs no replay.
type physicalObservations struct {
	mu                  sync.Mutex
	state, active, live *j.Object
	auth                *j.Object
}

func newPhysicalObservations() *physicalObservations {
	return &physicalObservations{state: j.New(), active: j.New(), live: j.New(), auth: j.New()}
}

func physicalNewerObservation(incoming, previous *j.Object) bool {
	if previous == nil {
		return true
	}
	if incoming.Get("owner") == previous.Get("owner") {
		return contextNumber(incoming.Get("version")) >= contextNumber(previous.Get("version"))
	}
	born := func(value any) float64 {
		parts := strings.Split(stringValue(value), ":")
		if len(parts) < 2 {
			return math.NaN()
		}
		number, ok := j.Number(parts[1]).(float64)
		if !ok {
			return math.NaN()
		}
		return number
	}
	before := born(previous.Get("owner"))
	return math.IsNaN(before) || math.IsInf(before, 0) || !(born(incoming.Get("owner")) < before)
}

func (o *physicalObservations) observe(input *j.Object) *j.Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	q := objectValue(j.Clone(input))
	lookup := stringValue(q.Get("lookupCall"))
	if lookup == "" {
		if source := objectValue(q.Get("source")); source != nil {
			o.state.Set("source", source.Copy().Merge(objectValue(o.state.Get("source"))))
		}
		for _, field := range []string{"definitionSources", "observation", "chatQueue", "chatCompaction", "media", "agenda", "playbookRuntimeInventory"} {
			incoming, previous := objectValue(q.Get(field)), objectValue(o.state.Get(field))
			if incoming == nil || !physicalNewerObservation(incoming, previous) {
				continue
			}
			if field == "media" {
				incoming.Set("directories", j.New().Merge(objectValue(previous.Get("directories"))).Merge(objectValue(incoming.Get("directories"))))
			} else if field == "agenda" {
				incoming.Set("automations", j.New().Merge(objectValue(incoming.Get("automations"))).Merge(objectValue(previous.Get("automations"))))
				for _, key := range []string{"automationRecords", "events", "todos"} {
					incoming.Set(key, j.New().Merge(objectValue(previous.Get(key))).Merge(objectValue(incoming.Get(key))))
				}
			}
			o.state.Set(field, incoming)
		}
		for _, field := range []string{"conversation", "sessionSummaries"} {
			incoming, previous := objectValue(q.Get(field)), objectValue(o.state.Get(field))
			if incoming != nil && (previous == nil || contextNumber(incoming.Get("version")) >= contextNumber(previous.Get("version"))) {
				o.state.Set(field, incoming)
			}
		}
		if live := objectValue(q.Get("liveRun")); live != nil {
			key := string(j.Encode([]any{live.Get("userId"), live.Get("id")}))
			previous := objectValue(o.live.Get(key))
			if previous == nil || contextNumber(live.Get("version")) >= contextNumber(previous.Get("version")) {
				o.live.Set(key, live)
			}
		}
		if next := objectValue(q.Get("pending")); next != nil {
			if id, ok := next.Get("callId").(string); ok {
				previous := objectValue(o.active.Get(id))
				model, nextModel := objectValue(previous.Get("nativeModel")), objectValue(next.Get("nativeModel"))
				olderModel := truthy(model.Get("reply")) && (nextModel == nil || nextModel.Get("operation") == model.Get("operation") && !truthy(nextModel.Get("reply")))
				lateResult := next.Get("domain") == "execution-host" && next.Get("command") == "result" && (previous == nil || previous.Get("command") == "result")
				if !lateResult && (truthy(next.Get("completed")) || !truthy(previous.Get("completed")) && !olderModel) {
					o.active.Set(id, next)
				}
			}
		}
		if settled := stringValue(q.Get("settled")); settled != "" {
			o.active.Del(settled)
		}
	}
	// Native publishers need confirmation of this update, not a copy of every
	// other live invocation. Ordinary observation clients keep their full reply.
	if q.Get("ackOnly") == true {
		return j.New()
	}
	result, active := j.New(), []any{}
	if lookup != "" {
		if selected := o.active.Get(lookup); selected != nil {
			active = append(active, selected)
		}
	} else {
		fields, selected := q.Get("fields").([]any)
		for _, field := range []string{"source", "definitionSources", "observation", "agenda", "media", "chatCompaction", "chatQueue", "conversation", "sessionSummaries", "playbookRuntimeInventory"} {
			if selected && !slices.Contains(fields, any(field)) {
				continue
			}
			if value := o.state.Get(field); value != nil {
				result.Set(field, value)
			}
		}
		if !selected {
			result.Set("liveRuns", o.live.Values())
			active = o.active.Values()
		}
	}
	return objectValue(j.Clone(result.Merge(j.New("active", active))))
}

func (o *physicalObservations) observeAuthentication(scope string, state *j.Object) *j.Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	previous := objectValue(o.auth.Get(scope))
	if state != nil {
		directory := previous.Get("directory")
		if directory == nil {
			directory = state.Get("directory")
		}
		previous = j.New("directory", j.Clone(directory),
			"securityKnown", previous.Get("securityKnown") == true || state.Get("securityKnown") == true,
			"profilesKnown", previous.Get("profilesKnown") == true || state.Get("profilesKnown") == true)
		o.auth.Set(scope, previous)
	}
	return objectValue(j.Clone(previous))
}

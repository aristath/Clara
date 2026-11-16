package domains

import (
	"context"
	"errors"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Generic agent effects already name a native workflow. Dispatch their child
// through the same canonical job host instead of a Go -> Node -> Go roundtrip.
// The effect's stable identity deduplicates accepted work across observation loss.
func (x *executionRuntime) agentEffect(ctx context.Context, job, effect *j.Object, operation string) (any, error) {
	options := objectValue(effect.Get("options"))
	name := "spawn_clara_agent"
	if options.Get("agent") == "magi" {
		name = "consult_magi"
	}
	args := j.New("prompt", effect.Get("prompt"))
	if truthy(options.Get("agent")) && name != "consult_magi" {
		args.Set("agent", options.Get("agent"))
	}
	if truthy(options.Get("reasoningEffort")) {
		args.Set("reasoning_effort", options.Get("reasoningEffort"))
	}
	if truthy(options.Get("systemPrompt")) && name == "spawn_clara_agent" {
		args.Set("system_prompt", options.Get("systemPrompt"))
	}
	origin := objectValue(job.Get("owner"))
	parent := job.Get("id")
	if job.Get("direct") == true {
		parent = origin.Get("parentJobId")
	}
	owner := j.New("userId", jobUser(job), "runId", operation, "workspace", origin.Get("workspace"))
	for _, field := range []string{"parentIteration", "sessionId", "profile"} {
		if origin.Get(field) != nil {
			owner.Set(field, origin.Get(field))
		}
	}
	if parent != nil {
		owner.Set("parentJobId", parent)
	}
	if options.Get("parentIteration") != nil {
		owner.Set("parentIteration", options.Get("parentIteration"))
	}
	profile, err := x.profile(jobUser(job))
	if err != nil {
		return nil, err
	}
	child, err := profile.Dispatch(ctx, j.New("name", name, "args", args, "callId", operation,
		"owner", owner, "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		return nil, err
	}
	result := objectValue(child.Get("result"))
	if result.Get("ok") != true {
		return nil, errors.New(stringValue(result.Get("text")))
	}
	return result.Get("text"), nil
}

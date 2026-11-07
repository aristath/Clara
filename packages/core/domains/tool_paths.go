package domains

import (
	"slices"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func (h *Handler) toolArgumentPaths(input *j.Object) *j.Object {
	name := stringValue(input.Get("tool"))
	args := objectValue(input.Get("value"))
	if strings.HasPrefix(name, "mcp__songya__") {
		return j.New("result", args)
	}
	folder := ""
	switch name {
	case "generate_image", "edit_image":
		folder = "generate-clara-image"
	case "generate_video":
		folder = "generate-clara-video"
	}
	if folder != "" {
		args = j.New("playbook_id", folder, "inputs", args)
		name = "run_playbook"
	}
	q := input.Copy()
	q.Set("op", "expandPaths")
	q.Set("value", args)
	inputs, id := objectValue(args.Get("inputs")), stringValue(args.Get("playbook_id"))
	if name != "run_playbook" || inputs == nil || args.Get("playbook_id") == nil {
		return workspace.Expand(q)
	}
	verbatim, prepared := input.Get("verbatimInputs").([]any)
	var source *j.Object
	if !prepared {
		verbatim = []any{}
		definition, err := h.toolPlaybook(input, id)
		source = objectValue(input.Get("source"))
		if err != nil {
			reply := fileReply(nil, err).Merge(j.New("source", source, "definitionSources", input.Get("definitionSources")))
			reply.Merge(j.New("storage", true, "retryable", true))
			return reply
		}
		if definition != nil {
			verbatim = arrayValue(definition.Get("verbatimInputs"))
		}
	}
	preserved, expandable := j.New(), j.New()
	for _, key := range inputs.Keys() {
		if slices.Contains(verbatim, any(key)) {
			preserved.Set(key, inputs.Get(key))
		} else {
			expandable.Set(key, inputs.Get(key))
		}
	}
	q.Set("value", args.Copy().Merge(j.New("inputs", expandable)))
	reply := workspace.Expand(q)
	// Preserve the metadata choice through a live host cwd-resolver round trip.
	// Replacing Core or editing the playbook cannot change which fields were literal.
	reply.Set("verbatimInputs", verbatim)
	if input.Has("definitionSources") {
		reply.Set("definitionSources", input.Get("definitionSources"))
	}
	if source != nil {
		reply.Set("source", source)
	}
	if result := objectValue(reply.Get("result")); result != nil {
		result.Ensure("inputs").Merge(preserved)
		if folder != "" {
			reply.Set("result", result.Get("inputs"))
		}
	}
	return reply
}

package domains

import (
	"path/filepath"
	"slices"
	"sort"
	"strings"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
	"golang.org/x/text/cases"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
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
		needle := cases.Lower(language.Und).String(j.Trim(id))
		if needle != "" {
			var err error
			source, err = h.registrySource(input)
			if err != nil {
				return j.New("error", err.Error(), "source", source)
			}
			entries, err := playbooks.ListDefinitionEntries(filepath.Join(h.appRoot, "data/playbooks"), filepath.Join(h.root, "playbooks"))
			if err != nil {
				return j.New("error", err.Error(), "source", source)
			}
			order := collate.New(language.Und)
			sort.SliceStable(entries, func(i, k int) bool {
				a, b := objectValue(entries[i]), objectValue(entries[k])
				if result := order.CompareString(stringValue(a.Get("name")), stringValue(b.Get("name"))); result != 0 {
					return result < 0
				}
				return order.CompareString(stringValue(a.Get("id")), stringValue(b.Get("id"))) < 0
			})
			for _, value := range entries {
				entry := objectValue(value)
				if entry.Get("invalid") != true && (cases.Lower(language.Und).String(stringValue(entry.Get("id"))) == needle || cases.Lower(language.Und).String(stringValue(entry.Get("name"))) == needle) {
					verbatim = arrayValue(entry.Get("verbatimInputs"))
					break
				}
			}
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

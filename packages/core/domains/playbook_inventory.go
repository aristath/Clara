package domains

import (
	"context"
	"path/filepath"
	"sort"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Core carries only the existing positive inventory, never record contents or
// another writer. The physical lifetime mirrors it for Core-only replacement;
// Core returns it before a replacement physical owner may open storage.
func (h *Handler) playbookInventoryCall(ctx context.Context, input *j.Object) *j.Object {
	host := stringValue(input.Get("executionHost"))
	current, err := h.callback(ctx, "jobProvider", h.defaultUser, j.New("command", "list"))
	if err != nil {
		return fileReply(nil, err)
	}
	if host == "" || objectValue(current).Get("host") != host {
		return j.New("error", "Playbook inventory belongs to the current execution lifetime")
	}
	h.playbookInventoryMu.Lock()
	defer h.playbookInventoryMu.Unlock()
	if h.playbookInventory == nil {
		// An explicit empty request reads native observations without touching
		// the writer or taking its guard mutex recursively.
		value, err := h.callback(ctx, "domainObservations", h.defaultUser, j.New())
		if err != nil {
			return fileReply(nil, err)
		}
		observed := objectValue(value)
		if _, available := observed.Get("active").([]any); !available {
			return j.New("error", "Playbook inventory observations remain unavailable")
		}
		if observed.Get("playbookRuntimeInventory") != nil && objectValue(observed.Get("playbookRuntimeInventory")) == nil {
			return j.New("error", "Retained playbook inventory needs repair")
		}
		h.playbookInventory = objectValue(j.Clone(observed.Get("playbookRuntimeInventory")))
		if h.playbookInventory == nil {
			h.playbookInventory = j.New("directory", nil, "metadata", []any{})
		}
	}
	if changes := objectValue(input.Get("changes")); changes != nil {
		previous := h.playbookInventory
		snapshot := previous.Copy()
		if directory := objectValue(changes.Get("directory")); directory != nil {
			if directory.Get("path") != filepath.Join(h.root, "playbook-runtime") {
				return j.New("error", "Playbook inventory directory belongs to its original application")
			}
			snapshot.Set("directory", j.Clone(directory))
		}
		paths := map[string]bool{}
		for _, value := range values(previous.Get("metadata")) {
			paths[stringValue(value)] = true
		}
		for _, value := range values(changes.Get("added")) {
			paths[stringValue(value)] = true
		}
		for _, value := range values(changes.Get("removed")) {
			delete(paths, stringValue(value))
		}
		names := make([]string, 0, len(paths))
		for path := range paths {
			names = append(names, path)
		}
		sort.Strings(names)
		metadata := make([]any, len(names))
		for i, name := range names {
			metadata[i] = name
		}
		snapshot.Merge(j.New("owner", host, "metadata", metadata, "revision", changes.Get("revision")))
		if _, err := h.callback(ctx, "domainObservations", h.defaultUser, j.New("playbookRuntimeInventory", snapshot)); err != nil {
			return fileReply(nil, err)
		}
		h.playbookInventory = snapshot
	}
	return j.New("result", j.Clone(h.playbookInventory))
}

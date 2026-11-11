package domains

import (
	"context"
	"errors"
	"golang.org/x/text/encoding/unicode"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

var mediaReferenceID = regexp.MustCompile(`(?i)[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}`)

// Query the current playbook writer rather than opening a second runtime store.
// These are live facts: retaining a snapshot as an effect receipt would miss
// references admitted after the first scan.
func (h *Handler) currentMediaReferences(ctx context.Context) (any, error) {
	value, err := h.callback(ctx, "playbookReferences", h.defaultUser, nil)
	if err != nil {
		return nil, err
	}
	runs, ok := value.([]any)
	if !ok {
		return nil, errors.New("Pending playbook references are unavailable")
	}
	observed, err := h.callback(ctx, "domainObservations", h.defaultUser, nil)
	if err != nil {
		return nil, err
	}
	active, ok := objectValue(observed).Get("active").([]any)
	if !ok {
		return nil, errors.New("Pending tool references are unavailable")
	}
	for _, frame := range active {
		if objectValue(frame).Get("toolInvocation") != nil {
			runs = append(runs, frame)
		}
	}
	return h.mediaReferences(runs)
}

func (h *Handler) mediaReferences(runs []any) (any, error) {
	assets, seen, pending := []any{}, map[string]bool{}, []string{}
	work := []any{}
	collect := func(value any) {
		text, ok := value.(string)
		if !ok {
			text = string(j.Encode(value))
		}
		for _, id := range mediaReferenceID.FindAllString(text, -1) {
			if !seen[id] {
				assets = append(assets, id)
				seen[id] = true
			}
		}
	}
	action := func(user string, record *j.Object) {
		meta := objectValue(record.Get("meta"))
		if truthy(meta.Get("archived")) || (!containsString([]string{"queued", "running", "pending"}, stringValue(meta.Get("status"))) && !(meta.Has("deliveredAt") && meta.Get("deliveredAt") == nil)) {
			return
		}
		collect(record)
		if !containsString([]string{"queued", "running", "pending"}, stringValue(meta.Get("status"))) {
			return
		}
		pending = append(pending, string(j.Encode(record)))
		work = append(work, j.New("kind", "job", "user", user, "record", meta, "references", string(j.Encode(record))))
	}
	read := func(path string) error {
		data, err := storage.ReadRegularFile(path)
		if err != nil {
			return err
		}
		text, _ := unicode.UTF8.NewDecoder().String(string(data))
		collect(text)
		return nil
	}
	var walk func(string, func(string) error, map[string]bool) error
	walk = func(root string, visit func(string) error, excluded map[string]bool) error {
		if err := h.media.Prepare(media.Record{"directory": root}); err != nil {
			return err
		}
		entries, err := storage.ReadDirectory(root)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if entry.Type()&os.ModeSymlink != 0 {
				return errors.New("Cannot establish media references through a symlink")
			}
			path := filepath.Join(root, entry.Name())
			if entry.IsDir() {
				if !excluded[entry.Name()] {
					if err := walk(path, visit, excluded); err != nil {
						return err
					}
				}
			} else if entry.Type().IsRegular() {
				if err := visit(path); err != nil {
					return err
				}
			}
		}
		return h.media.Prepare(media.Record{"directory": root})
	}
	document := func(path string) error {
		if strings.HasSuffix(path, ".json") || strings.HasSuffix(path, ".md") {
			return read(path)
		}
		return nil
	}
	users := filepath.Join(h.root, "users")
	if err := h.media.Prepare(media.Record{"usersDirectory": users}); err != nil {
		return nil, err
	}
	entries, err := storage.ReadDirectory(users)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	for _, user := range entries {
		if !user.IsDir() {
			continue
		}
		root := filepath.Join(users, user.Name())
		if err := h.media.Prepare(media.Record{"directory": root}); err != nil {
			return nil, err
		}
		if err := h.conversations.Documents(filepath.Join(root, "chats"), func(chat *j.Object) error {
			collect(objectValue(chat.Get("metadata")).Get("meta"))
			collect(chat.Get("note"))
			queue := objectValue(objectValue(chat.Get("state")).Get("queue"))
			for _, key := range queue.Keys() {
				row := queue.Get(key)
				if containsString([]string{"queued", "running"}, stringValue(objectValue(row).Get("status"))) {
					collect(row)
				}
			}
			actions := func(value any) {
				records := objectValue(value)
				for _, key := range records.Keys() {
					action(user.Name(), objectValue(records.Get(key)))
				}
			}
			actions(chat.Get("actions"))
			for _, item := range values(chat.Get("messages")) {
				message := objectValue(item)
				actions(message.Get("actions"))
				for _, part := range values(objectValue(message.Get("content")).Get("parts")) {
					kind := objectValue(part).Get("type")
					if kind != "tool_call" && kind != "tool_result" {
						collect(part)
					}
				}
			}
			return nil
		}); err != nil {
			return nil, err
		}
		if err := walk(filepath.Join(root, "actions"), func(path string) error {
			if !strings.HasSuffix(path, ".md") {
				return nil
			}
			data, err := storage.ReadRegularFile(path)
			if err != nil {
				return err
			}
			blocks, err := conversations.Blocks(string(data))
			if err != nil {
				return err
			}
			for _, item := range blocks {
				block := objectValue(item)
				if block.Get("kind") != "action" {
					return errors.New("Invalid standalone action")
				}
				record, err := conversations.ParseAction(objectValue(block.Get("metadata")), stringValue(block.Get("body")))
				if err != nil {
					return err
				}
				action(user.Name(), record)
			}
			return nil
		}, nil); err != nil {
			return nil, err
		}
		children, err := storage.ReadDirectory(root)
		if err != nil {
			return nil, err
		}
		for _, entry := range children {
			if containsString([]string{"assets", "chats", "actions"}, entry.Name()) {
				continue
			}
			path := filepath.Join(root, entry.Name())
			if entry.IsDir() {
				if err := walk(path, document, nil); err != nil {
					return nil, err
				}
			} else if entry.Type().IsRegular() {
				if err := document(path); err != nil {
					return nil, err
				}
			}
		}
	}
	playbooks := filepath.Join(h.root, "playbooks")
	for _, root := range []string{filepath.Join(h.root, "shared"), playbooks} {
		if err := walk(root, document, map[string]bool{"artifacts": true}); err != nil {
			return nil, err
		}
	}
	runWork := []*j.Object{}
	for _, item := range runs {
		row := objectValue(item)
		kind, user := "playbook", stringValue(row.Get("runAsUserId"))
		if row.Get("toolInvocation") != nil {
			// Retained tool inputs and accepted outputs are live references.
			// Catalogue/security checkpoints describe unrelated records too;
			// they must never pin the entire observed library against deletion.
			row = row.Without("source", "observation", "agenda", "media", "conversation", "sessionSummaries")
			item = row
			kind, user = "tool", stringValue(objectValue(row.Get("toolInvocation")).Get("user"))
			if row.Get("completed") != nil || row.Get("mediaDeletionOwner") != nil {
				collect(item)
				continue
			}
		}
		text := string(j.Encode(item))
		collect(text)
		runWork = append(runWork, j.New("kind", kind, "user", user, "record", row, "references", text))
	}
	if len(runWork) > 0 {
		if err := walk(filepath.Join(playbooks, "artifacts"), func(path string) error {
			if !strings.HasSuffix(path, ".json") {
				return nil
			}
			var data []byte
			for _, item := range runWork {
				row := objectValue(item.Get("record"))
				for _, key := range []string{"id", "runId"} {
					if id := stringValue(row.Get(key)); id != "" && strings.Contains(path, id) {
						if data == nil {
							var err error
							data, err = storage.ReadRegularFile(path)
							if err != nil {
								return err
							}
							collect(string(data))
						}
						item.Set("references", stringValue(item.Get("references"))+"\n"+string(data))
						break
					}
				}
			}
			return nil
		}, nil); err != nil {
			return nil, err
		}
	}
	for _, item := range runWork {
		pending = append(pending, stringValue(item.Get("references")))
		work = append(work, item)
	}
	if err := h.media.Prepare(media.Record{"usersDirectory": users}); err != nil {
		return nil, err
	}
	return j.New("assets", assets, "pending", strings.Join(pending, "\n"), "work", work), nil
}

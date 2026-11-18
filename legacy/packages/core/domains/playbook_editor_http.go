package domains

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func playbookEditorPath(path string) bool {
	_, run := playbookRunPath(path)
	return path == "/api/playbooks" || strings.HasPrefix(path, "/api/playbooks/") && !run
}

func (h *Handler) definitionCall(ctx context.Context, user, op string, args ...any) (any, error) {
	input := j.New("domain", "playbook-definitions", "user", user, "request", j.New("op", op, "args", args, "corePlaybookDir", filepath.Join(h.appRoot, "data/playbooks"), "userPlaybookDir", filepath.Join(h.root, "playbooks")))
	var reply *j.Object
	var err error
	if retainedWrite(input) {
		reply, err = h.runLocalWrite(ctx, input, false)
	} else {
		reply = h.privateCallContext(ctx, input)
	}
	if err != nil {
		return nil, err
	}
	if reply.Has("result") {
		reply = objectValue(reply.Get("result"))
	}
	if problem := objectValue(reply.Get("error")); problem != nil {
		return nil, errors.New(stringValue(problem.Get("message")))
	}
	if problem, ok := reply.Get("error").(string); ok {
		return nil, errors.New(problem)
	}
	return reply.Get("value"), nil
}

func publicDefinition(raw any) *j.Object {
	entry := objectValue(j.Clone(raw))
	if entry.Get("cwd") == entry.Get("playbookDir") {
		entry.Del("cwd")
	}
	return entry.Without("playbookDir").Merge(j.New("format", "folder"))
}

var playbookSlug = regexp.MustCompile(`[^a-z0-9]+`)

func (h *Handler) playbookEditorHTTP(r *http.Request, user string) (int, any, error) {
	ctx := r.Context()
	rows, err := h.playbookEntries(j.New())
	if err != nil {
		return 0, nil, err
	}
	if r.URL.Path == "/api/playbooks" {
		switch r.Method + " /api/playbooks" {
		case "GET /api/playbooks":
			result := []any{}
			for _, entry := range rows {
				result = append(result, publicDefinition(entry))
			}
			return 200, result, nil
		case "POST /api/playbooks":
			q, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			name := j.Trim(stringValue(q.Get("name")))
			if name == "" {
				name = "Untitled playbook"
			}
			slug := strings.Trim(playbookSlug.ReplaceAllString(strings.ToLower(name), "-"), "-")
			if slug == "" {
				slug = "playbook"
			}
			value, err := h.definitionCall(ctx, user, "create", slug, name)
			if err != nil {
				return 0, nil, failure{400, err.Error()}
			}
			return 201, publicDefinition(value), nil
		}
		return notFound()
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/playbooks/"), "/")
	for i, part := range parts {
		if decoded, err := url.PathUnescape(part); err == nil {
			parts[i] = decoded
		}
	}
	id := parts[0]
	var entry *j.Object
	for _, raw := range rows {
		if objectValue(raw).Get("id") == id {
			entry = objectValue(raw)
			break
		}
	}
	if len(parts) == 1 {
		if entry == nil {
			return 0, nil, failure{404, "Playbook not found"}
		}
		switch r.Method + " /api/playbooks/[id]" {
		case "GET /api/playbooks/[id]":
			return 200, publicDefinition(entry), nil
		case "DELETE /api/playbooks/[id]":
			if _, err := h.definitionCall(ctx, user, "delete", id); err != nil {
				return 0, nil, failure{409, err.Error()}
			}
			return 200, j.New("ok", true), nil
		}
		return notFound()
	}
	if len(parts) == 2 && parts[1] == "validate" && r.Method+" /api/playbooks/[id]/validate" == "GET /api/playbooks/[id]/validate" {
		if entry == nil {
			return 0, nil, failure{404, "Playbook not found"}
		}
		problems := []any{}
		if entry.Get("invalid") == true {
			problems = append(problems, entry.Get("error"))
		}
		return 200, j.New("ok", entry.Get("invalid") != true, "errors", problems, "warnings", []any{}), nil
	}
	if len(parts) > 3 || len(parts) < 2 || parts[1] != "files" && parts[1] != "meta" {
		return notFound()
	}
	folder, err := h.definitionCall(ctx, user, "isFolder", id)
	if err != nil {
		return 0, nil, err
	}
	if folder != true {
		return 0, nil, failure{404, "Playbook is not a folder-based playbook"}
	}
	operation := ""
	args := []any{id}
	status := 200
	switch {
	case len(parts) == 2 && parts[1] == "meta" && r.Method+" /api/playbooks/[id]/meta" == "PUT /api/playbooks/[id]/meta":
		q, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		operation = "updateMeta"
		args = append(args, q)
	case len(parts) == 2 && parts[1] == "files":
		switch r.Method + " /api/playbooks/[id]/files" {
		case "GET /api/playbooks/[id]/files":
			operation = "files"
		case "POST /api/playbooks/[id]/files":
			q, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			name := j.Trim(stringValue(q.Get("name")))
			if name == "" {
				return 0, nil, failure{400, "name must be a non-empty string"}
			}
			operation = "createFile"
			args = append(args, name, stringValue(q.Get("content")))
			status = 201
		}
	case len(parts) == 3 && parts[1] == "files":
		args = append(args, parts[2])
		switch r.Method + " /api/playbooks/[id]/files/[file]" {
		case "GET /api/playbooks/[id]/files/[file]":
			operation = "readFile"
		case "DELETE /api/playbooks/[id]/files/[file]":
			operation = "deleteFile"
		case "PUT /api/playbooks/[id]/files/[file]":
			q, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			text, ok := q.Get("content").(string)
			if !ok {
				return 0, nil, failure{400, "content must be a string"}
			}
			operation = "writeFile"
			args = append(args, text)
		}
	}
	if operation == "" {
		return notFound()
	}
	value, err := h.definitionCall(ctx, user, operation, args...)
	if err != nil {
		status := 400
		if operation == "readFile" || operation == "deleteFile" {
			if strings.Contains(err.Error(), "not found") {
				status = 404
			}
		}
		if operation == "deleteFile" && strings.Contains(err.Error(), "cannot be deleted") || operation == "createFile" && strings.Contains(err.Error(), "already exists") {
			status = 409
		}
		return 0, nil, failure{status, err.Error()}
	}
	if operation == "updateMeta" {
		value = publicDefinition(value)
	}
	if operation == "deleteFile" {
		value = j.New("ok", true)
	}
	if operation == "files" {
		order, err := workspace.NewLocaleOrder()
		if err != nil {
			return 0, nil, err
		}
		defer order.Close()
		rank := func(name string) int {
			if name == "playbook.json" {
				return 0
			}
			if name == "playbook.js" {
				return 1
			}
			return 2
		}
		files := values(value)
		sort.SliceStable(files, func(i, k int) bool {
			a, b := stringValue(objectValue(files[i]).Get("name")), stringValue(objectValue(files[k]).Get("name"))
			if rank(a) != rank(b) {
				return rank(a) < rank(b)
			}
			return order.CompareString(a, b) < 0
		})
		if err := order.Err(); err != nil {
			return 0, nil, err
		}
		value = files
	}
	return status, value, nil
}

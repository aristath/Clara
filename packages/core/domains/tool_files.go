package domains

import (
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	conversations "github.com/aristath/go-conversations"
	identity "github.com/aristath/go-identity"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

func documentPaths(directory, prefix string) ([]string, error) {
	entries, err := storage.ReadDir(directory)
	if err != nil {
		return nil, err
	}
	result := []string{}
	for _, entry := range entries {
		path := prefix + entry.Name()
		if entry.IsDir() {
			paths, err := documentPaths(filepath.Join(directory, entry.Name()), path+"/")
			if err != nil {
				return nil, err
			}
			result = append(result, paths...)
		} else if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), ".md") {
			result = append(result, path)
		}
	}
	sort.Slice(result, func(i, k int) bool { return j.CompareUTF16(result[i], result[k]) })
	return result, nil
}

func toolPaging(args *j.Object, field string, fallback, minimum, maximum float64) (float64, error) {
	if !args.Has(field) {
		return fallback, nil
	}
	value, ok := args.Get(field).(float64)
	if !ok || !j.SafeInteger(value) || value < minimum || value > maximum {
		return 0, fmt.Errorf("%s must be an integer between %s and %s", field, j.String(minimum), j.String(maximum))
	}
	return value, nil
}

func readToolText(path string, authorize func(string) error) (string, error) {
	file, _, err := storage.OpenReadFile(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	if authorize != nil {
		if err := authorize(storage.DescriptorPath(file)); err != nil {
			return "", err
		}
	}
	data, err := io.ReadAll(file)
	if err != nil {
		return "", err
	}
	decoded, err := unicode.UTF8.NewDecoder().Bytes(data)
	return string(decoded), err
}

func (h *Handler) fileAccess(user, profile string, write bool) func(string) error {
	return func(path string) error {
		policy := identity.Store{UsersRoot: filepath.Join(h.root, "users"), User: user, DefaultUser: h.defaultUser}
		return policy.CheckAccess(path, write, profile)
	}
}

func (h *Handler) writeFileTool(user string, input *j.Object) *j.Object {
	args := objectValue(input.Get("args"))
	path, err := h.toolString(args, "path", true)
	if err != nil {
		return fileReply(nil, err)
	}
	pending, _ := input.Get("pending").(*j.Object)
	target := j.UTF8(path)
	if cwd := stringValue(input.Get("executionCwd")); cwd != "" && !filepath.IsAbs(target) {
		target = filepath.Join(j.UTF8(cwd), target)
	}
	if pending == nil && input.Get("accepted") != true {
		if err := h.fileAccess(user, "", true)(target); err != nil {
			return fileReply(nil, err)
		}
	}
	// stringArg requires an actual string, including for empty content.
	content, ok := args.Get("content").(string)
	if !ok {
		_, err = h.toolString(args, "content", true)
		return fileReply(nil, err)
	}
	if input.Get("accepted") != true {
		if pending == nil {
			appendMode, err := h.toolBoolean(args.Get("append"), "append")
			if err != nil {
				return fileReply(nil, err)
			}
			target, err = storage.ResolvePath(target)
			if err != nil {
				return fileReply(nil, err)
			}
			mode := "overwrite"
			if appendMode == true {
				mode = "append"
			}
			pending = j.New("domain", "file-write", "op", "write", "user", user, "callId", input.Get("callId"), "path", target, "content", content, "mode", mode)
		}
		pending = pending.Copy()
		if input.Get("recovering") == true {
			pending.Set("recovering", true)
		}
		reply := h.privateCall(pending)
		if next, ok := reply.Get("next").(*j.Object); ok {
			outer := input.Copy()
			outer.Del("recovering")
			outer.Set("pending", next)
			reply.Set("next", outer)
			return reply
		}
		if reply.Get("error") != nil {
			return reply
		}
	}
	text, err := h.llmString("tool_results.write_file.ok", map[string]any{"bytes": len(j.CodeUnits(content)), "path": path})
	if err != nil {
		next := input.Copy()
		next.Set("accepted", true)
		next.Set("settling", true)
		next.Del("pending")
		return j.New("error", err.Error(), "next", next, "delay", 250)
	}
	return j.New("result", text)
}

func (h *Handler) fileTool(user string, input *j.Object) *j.Object {
	args := objectValue(input.Get("args"))
	name := stringValue(input.Get("op"))
	if name == "list_docs" || name == "read_doc" {
		path := ""
		if name == "read_doc" {
			var err error
			path, err = h.toolString(args, "path", true)
			if err != nil {
				return j.New("error", err.Error())
			}
		}
		paths, err := documentPaths(filepath.Join(h.appRoot, "docs"), "")
		if err != nil {
			return fileReply(nil, err)
		}
		if name == "list_docs" {
			return j.New("result", strings.Join(paths, "\n"))
		}
		if !slices.Contains(paths, path) {
			return j.New("error", "Unknown documentation path. Use list_docs to find available documents.")
		}
		data, err := storage.ReadRegularFile(filepath.Join(h.appRoot, "docs", path))
		if err != nil {
			return fileReply(nil, err)
		}
		decoded, err := unicode.UTF8.NewDecoder().Bytes(data)
		return fileReply(string(decoded), err)
	}
	path, err := h.toolString(args, "path", true)
	if err != nil {
		return j.New("error", err.Error())
	}
	target := j.UTF8(path)
	if cwd := stringValue(input.Get("executionCwd")); cwd != "" && !filepath.IsAbs(target) {
		target = filepath.Join(j.UTF8(cwd), target)
	}
	if name == "list_directory" {
		entries, err := storage.ReadDir(target)
		if err != nil {
			return fileReply(nil, err)
		}
		lines := []string{}
		for _, entry := range entries {
			kind := "file"
			if entry.IsDir() {
				kind = "directory"
			}
			label, err := h.llmString("tool_results.list_directory."+kind, nil)
			if err != nil {
				return j.New("error", err.Error())
			}
			entryName, _ := unicode.UTF8.NewDecoder().String(entry.Name())
			lines = append(lines, label+" "+entryName)
		}
		return j.New("result", strings.Join(lines, "\n"))
	}
	ctx := objectValue(input.Get("context"))
	var authorize func(string) error
	if name == "read_file" {
		authorize = h.fileAccess(user, stringValue(ctx.Get("profile")), false)
		if err := authorize(target); err != nil {
			return fileReply(nil, err)
		}
		if stringValue(ctx.Get("playbookId")) != "" && ctx.Get("modelFacing") != true && !args.Has("offset") && !args.Has("max_chars") {
			text, err := readToolText(target, authorize)
			return fileReply(text, err)
		}
	}
	offset, err := toolPaging(args, "offset", 0, 0, 9007199254740991)
	if err != nil {
		return j.New("error", err.Error())
	}
	maximum, err := toolPaging(args, "max_chars", 16000, 1, 16000)
	if err != nil {
		return j.New("error", err.Error())
	}
	text, err := readToolText(target, authorize)
	if err != nil {
		return fileReply(nil, err)
	}
	// The existing estimate is ceil(UTF-8 bytes / 3). FilePage shares the
	// exact code-point and byte-boundary rules without repeated binary reads.
	page, err := conversations.FilePage(text, offset, maximum, 4000*3+1024)
	if err != nil {
		return j.New("error", err.Error())
	}
	page.Set("endOffset", min(page.Get("endOffset").(float64), page.Get("totalCharacters").(float64)))
	data := j.New("path", path)
	for _, field := range []string{"offset", "endOffset", "totalCharacters", "nextOffset"} {
		data.Set(field, page.Get(field))
	}
	return j.New("result", j.New("ok", true, "text", page.Get("text"), "data", data))
}

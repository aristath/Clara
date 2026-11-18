package domains

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
	"golang.org/x/text/encoding/unicode"
)

func (h *Handler) fileRoute(r *http.Request, user string) (int, any, error) {
	w := workspace.Workspace{Root: h.root, UserID: user}
	switch r.URL.Path {
	case "/api/files", "/api/files/content", "/api/files/upload":
	default:
		return notFound()
	}
	path := r.URL.Query().Get("path")
	if r.Method == "GET" {
		switch r.URL.Path {
		case "/api/files":
			value, err := h.workspace.List(w, path)
			return 200, value, fileError(err)
		case "/api/files/content":
			value, err := w.Read(path, nil)
			return 200, value, fileError(err)
		}
	}
	if r.URL.Path == "/api/files/upload" && r.Method == "POST" {
		return h.upload(r, w)
	}
	if r.URL.Path != "/api/files" && r.URL.Path != "/api/files/content" {
		return notFound()
	}
	if r.URL.Path == "/api/files" && r.Method != "POST" || r.URL.Path == "/api/files/content" && r.Method != "PUT" {
		return notFound()
	}
	input, err := body(r)
	if err != nil {
		return 0, nil, err
	}
	if r.URL.Path == "/api/files/content" {
		path, err = requireText(input.Get("path"), "path")
		if err != nil {
			return 0, nil, err
		}
		content, err := requireText(input.Get("content"), "content")
		if err != nil {
			return 0, nil, err
		}
		value, err := h.workspace.Write(w, path, []byte(j.UTF8(content)), false)
		return 200, value, fileError(err)
	}
	action, err := requireText(input.Get("action"), "action")
	if err != nil {
		return 0, nil, err
	}
	switch action {
	case "mkdir", "file", "rename", "delete":
		path, err = requireText(input.Get("path"), "path")
		if err != nil {
			return 0, nil, err
		}
	default:
		return 0, nil, failure{400, "Unsupported file action"}
	}
	switch action {
	case "mkdir":
		value, err := w.Directory(path)
		return 201, value, fileError(err)
	case "file":
		value, err := h.workspace.Write(w, path, []byte(j.UTF8(stringValue(input.Get("content")))), true)
		if os.IsExist(err) {
			normalized, _ := workspace.CleanPath(path)
			err = fmt.Errorf("EEXIST: file already exists, open '%s'", filepath.Join(h.root, normalized))
		}
		return 201, value, fileError(err)
	case "rename", "delete":
		next := ""
		if action == "rename" {
			next, err = requireText(input.Get("nextPath"), "nextPath")
			if err != nil {
				return 0, nil, err
			}
		}
		value, err := h.workspace.Call(workspace.Request{Op: action, Root: h.root, UserID: user, Path: path, NextPath: next})
		return 200, value, fileError(err)
	default:
		return 0, nil, failure{400, "Unsupported file action"}
	}
}

func fileError(err error) error {
	if err == nil {
		return nil
	}
	return failure{400, err.Error()}
}

func fileReply(value any, err error) *j.Object {
	if err == nil {
		return wireObject(map[string]any{"result": value})
	}
	reply := j.New("error", err.Error())
	var errno syscall.Errno
	if errors.As(err, &errno) {
		reply.Set("errno", -int(errno))
	}
	return reply
}

func (h *Handler) rawFile(w http.ResponseWriter, r *http.Request, user string) {
	stream, file, err := (workspace.Workspace{Root: h.root, UserID: user}).Open(r.Context(), r.URL.Query().Get("path"))
	if err != nil {
		jsonResponse(w, 400, j.New("message", err.Error()))
		return
	}
	defer stream.Close()
	if _, err := h.sourceRoot(nil); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	if r.URL.Path == "/_clara/domains/file" {
		w.Header().Set("X-Clara-Filename", base64.StdEncoding.EncodeToString([]byte(file.Filename)))
	}
	w.Header().Set("Content-Type", file.MimeType)
	w.Header().Set("Content-Length", fmt.Sprint(file.SizeBytes))
	w.Header().Set("Content-Disposition", `inline; filename="`+strings.ReplaceAll(file.Filename, `"`, "")+`"`)
	_, _ = io.Copy(w, stream)
}

func (h *Handler) privateFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		jsonResponse(w, 405, j.New("message", "Method not allowed"))
		return
	}
	var source *j.Object
	if raw := r.URL.Query().Get("source"); raw != "" {
		value, err := j.Decode([]byte(raw))
		if err != nil {
			jsonResponse(w, 400, j.New("message", err.Error()))
			return
		}
		source, _ = value.(*j.Object)
	}
	if _, err := h.sourceRoot(source); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	user, err := h.userID(r.URL.Query().Get("user"))
	if err != nil {
		jsonResponse(w, 400, j.New("message", err.Error()))
		return
	}
	h.rawFile(w, r, user)
}

func (h *Handler) upload(r *http.Request, w workspace.Workspace) (int, any, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil {
		return 0, nil, err
	}
	if mediaType == "application/x-www-form-urlencoded" {
		return 0, nil, failure{400, "files are required"}
	}
	reader := multipart.NewReader(r.Body, params["boundary"])
	type uploadFile struct {
		name string
		data []byte
	}
	files := []uploadFile{}
	path := ""
	pathSeen := false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return 0, nil, err
		}
		data, err := io.ReadAll(part)
		if err != nil {
			return 0, nil, err
		}
		_, disposition, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if err != nil {
			return 0, nil, err
		}
		filename, isFile := disposition["filename"]
		if part.FormName() == "path" && !pathSeen {
			pathSeen = true
			if !isFile {
				decoded, _ := unicode.UTF8.NewDecoder().Bytes(data)
				path = string(decoded)
			}
		}
		if part.FormName() == "files" && isFile {
			decoded, _ := unicode.UTF8.NewDecoder().Bytes([]byte(filename))
			files = append(files, uploadFile{string(decoded), data})
		}
	}
	if len(files) == 0 {
		return 0, nil, failure{400, "files are required"}
	}
	saved := []workspace.Entry{}
	for _, file := range files {
		path := strings.TrimRight(path, "/")
		if path != "" {
			path += "/"
		}
		name := file.name
		if name != "" {
			name = filepath.Base(name)
		}
		entry, err := h.workspace.Write(w, path+name, file.data, true)
		if err != nil {
			return 0, nil, err
		}
		saved = append(saved, entry)
	}
	return 201, map[string]any{"files": saved}, nil
}

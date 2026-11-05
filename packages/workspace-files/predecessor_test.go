package workspacefiles

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"syscall"
	"testing"
)

// Captured from the original TS facade, including its bytes and filesystem effects.
// Exercise the native library directly now that the facade has no application caller.
func TestWorkspaceReplaysAllCapturedResultsAndFiles(t *testing.T) {
	var fixture struct {
		Files      map[string]string `json:"files"`
		Links      map[string]string `json:"links"`
		Operations []struct {
			Name     string            `json:"name"`
			Args     []json.RawMessage `json:"args"`
			User     string            `json:"user"`
			Expected any               `json:"expected"`
		} `json:"operations"`
		FinalFiles []map[string]any `json:"finalFiles"`
	}
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	root, outside := t.TempDir(), t.TempDir()
	for path, content := range fixture.Files {
		bytes, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			t.Fatal(err)
		}
		path = filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(path), 0777); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, bytes, 0666); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("outside"), 0666); err != nil {
		t.Fatal(err)
	}
	for path, target := range fixture.Links {
		if strings.HasPrefix(target, "<outside>") {
			target = strings.ReplaceAll(target, "<outside>", outside)
		} else {
			target = filepath.Join(root, target)
		}
		if err := os.Symlink(target, filepath.Join(root, path)); err != nil {
			t.Fatal(err)
		}
	}
	normalize := func(value any) any {
		encoded, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		encoded = []byte(strings.ReplaceAll(strings.ReplaceAll(string(encoded), root, "<root>"), outside, "<outside>"))
		var decoded any
		if err := json.Unmarshal(encoded, &decoded); err != nil {
			t.Fatal(err)
		}
		return normalizeWorkspaceTimestamp(decoded)
	}
	owner := &Owner{}
	for index, op := range fixture.Operations {
		args := []any{}
		for _, raw := range op.Args {
			var arg any
			if err := json.Unmarshal(raw, &arg); err != nil {
				t.Fatal(err)
			}
			args = append(args, arg)
		}
		path := ""
		if len(args) > 0 {
			path, _ = args[0].(string)
		}
		user := op.User
		if user == "" {
			user = "user-1"
		}
		w := Workspace{root, user}
		var value any
		var err error
		switch op.Name {
		case "cleanWorkspaceRelativePath":
			value, err = CleanPath(path)
		case "mimeTypeFor":
			value = MimeType(path)
		case "listWorkspaceFiles":
			value, err = owner.List(w, path)
		case "readWorkspaceFile":
			var limit any
			if len(args) > 1 {
				limit = args[1].(map[string]any)["maxBytes"]
			}
			value, err = w.Read(path, limit)
		case "inspectWorkspaceFile":
			value, err = w.Inspect(path)
		case "createWorkspaceDirectory":
			value, err = w.Directory(path)
		case "renameWorkspacePath":
			value, err = owner.Call(Request{Root: root, UserID: user, Op: "rename", Path: path, NextPath: args[1].(string)})
		case "deleteWorkspacePath":
			value, err = owner.Call(Request{Root: root, UserID: user, Op: "delete", Path: path})
		case "writeWorkspaceTextFile", "createWorkspaceTextFile", "writeWorkspaceBinaryFile", "createWorkspaceBinaryFile":
			var bytes []byte
			if strings.Contains(op.Name, "Binary") {
				bytes, err = base64.StdEncoding.DecodeString(args[1].(map[string]any)["base64"].(string))
			} else {
				bytes = []byte(args[1].(string))
			}
			if err == nil {
				value, err = owner.Write(w, path, bytes, strings.HasPrefix(op.Name, "create"))
			}
		case "openWorkspaceReadStream":
			var stream *os.File
			var file File
			stream, file, err = w.Open(context.Background(), path)
			if err == nil {
				var bytes []byte
				bytes, err = io.ReadAll(stream)
				_ = stream.Close()
				value = map[string]any{"sizeBytes": file.SizeBytes, "mimeType": file.MimeType, "filename": file.Filename, "data": base64.StdEncoding.EncodeToString(bytes)}
			}
		case "createWorkspaceStreamFile":
			value, err = capturedWorkspaceStream(w, path, args[1].(map[string]any))
		default:
			t.Fatalf("unmapped operation %s", op.Name)
		}
		actual := map[string]any{"value": value}
		if err != nil {
			problem := map[string]any{"message": err.Error()}
			var errno syscall.Errno
			if errors.As(err, &errno) {
				problem = map[string]any{"code": capturedErrno(errno)}
			}
			actual = map[string]any{"error": problem}
		}
		if got := normalize(actual); !reflect.DeepEqual(got, op.Expected) {
			t.Fatalf("%d %s %s: got %v, want %v", index, op.Name, path, got, op.Expected)
		}
	}
	final := []map[string]any{}
	var visit func(string) error
	visit = func(directory string) error {
		entries, err := os.ReadDir(filepath.Join(root, directory))
		if err != nil {
			return err
		}
		for _, entry := range entries {
			relative := filepath.Join(directory, entry.Name())
			path := filepath.Join(root, relative)
			info, err := os.Lstat(path)
			if err != nil {
				return err
			}
			if !info.IsDir() {
				file := map[string]any{"path": relative}
				if info.Mode()&os.ModeSymlink != 0 {
					target, err := os.Readlink(path)
					if err != nil {
						return err
					}
					file["link"] = target
				} else {
					bytes, err := os.ReadFile(path)
					if err != nil {
						return err
					}
					file["data"], file["mode"] = base64.StdEncoding.EncodeToString(bytes), float64(info.Mode().Perm())
				}
				final = append(final, file)
			}
			// Node's recursive inventory also visits directory symlink aliases.
			if target, err := os.Stat(path); err == nil && target.IsDir() {
				if err := visit(relative); err != nil {
					return err
				}
			}
		}
		return nil
	}
	err = visit("")
	sort.Slice(final, func(a, b int) bool { return final[a]["path"].(string) < final[b]["path"].(string) })
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(outside, "secret.txt"))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range fixture.FinalFiles {
		if _, ok := file["mode"]; ok {
			file["mode"] = float64(info.Mode().Perm())
		}
	}
	if got := normalize(final); !reflect.DeepEqual(got, normalize(fixture.FinalFiles)) {
		t.Fatalf("filesystem effects changed: got %v, want %v", got, fixture.FinalFiles)
	}
	if bytes, err := os.ReadFile(filepath.Join(outside, "secret.txt")); err != nil || string(bytes) != "outside" {
		t.Fatalf("outside file changed: %q %v", bytes, err)
	}
}

func normalizeWorkspaceTimestamp(value any) any {
	switch v := value.(type) {
	case map[string]any:
		for key, item := range v {
			if key == "updatedAt" {
				v[key] = "<timestamp>"
			} else {
				v[key] = normalizeWorkspaceTimestamp(item)
			}
		}
	case []any:
		for i, item := range v {
			v[i] = normalizeWorkspaceTimestamp(item)
		}
	}
	return value
}
func capturedErrno(errno syscall.Errno) string {
	switch errno {
	case syscall.EEXIST:
		return "EEXIST"
	case syscall.ENOENT:
		return "ENOENT"
	case syscall.EISDIR:
		return "EISDIR"
	case syscall.ENOTDIR:
		return "ENOTDIR"
	case syscall.EACCES:
		return "EACCES"
	}
	return errno.Error()
}
func capturedWorkspaceStream(w Workspace, path string, input map[string]any) (any, error) {
	// The application now receives these chunks in its native multipart reader.
	// A failed incoming source never reaches the create operation.
	var content strings.Builder
	for _, chunk := range input["chunks"].([]any) {
		content.WriteString(chunk.(string))
	}
	if message, ok := input["error"].(string); ok {
		return nil, errors.New(message)
	}
	return (&Owner{}).Write(w, path, []byte(content.String()), true)
}

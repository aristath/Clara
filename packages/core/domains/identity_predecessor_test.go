package domains

import (
	"encoding/base64"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	identity "github.com/aristath/go-identity"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestIdentityApplicationReplaysAllCapturedResultsAndRevisionFiles(t *testing.T) {
	data, err := os.ReadFile("../../identity/testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := value.(*j.Object)
	root, appRoot := t.TempDir(), t.TempDir()
	h := New(root, appRoot, "user-1", nil)
	defer h.Close()
	for _, value := range fixture.Get("operations").([]any) {
		op := value.(*j.Object)
		args := op.Get("args").([]any)
		if op.Get("name") == "saveIdentity" && len(args) > 3 && args[3] == "new-person" {
			definition := op.Get("expected").(*j.Object).Get("value").(*j.Object).Get("soulDefinition").(*j.Object)
			seed := definition.Get("modules").(*j.Object).Get("SOUL-CORE-SUBCONSCIOUS.md").(string)
			path := filepath.Join(appRoot, "data/soul-seed.md")
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(seed), 0600); err != nil {
				t.Fatal(err)
			}
			break
		}
	}
	for _, value := range fixture.Get("operations").([]any) {
		op := value.(*j.Object)
		name := op.Get("name").(string)
		args := op.Get("args").([]any)
		input := j.New("domain", "identity", "user", op.Get("user"), "now", float64(1720000000000))
		var reply *j.Object
		switch name {
		case "corrupt":
			if err := os.WriteFile(filepath.Join(root, args[0].(string)), []byte("damaged"), 0600); err != nil {
				t.Fatal(err)
			}
			reply = j.New("result", nil)
		case "link":
			if err := os.Symlink(filepath.Join(root, args[0].(string)), filepath.Join(root, args[1].(string))); err != nil {
				t.Fatal(err)
			}
			reply = j.New("result", nil)
		case "seedSoul":
			input.Set("user", args[0])
			input.Set("op", "mutate")
			input.Set("action", "seed")
		case "saveIdentity":
			input.Set("op", "mutate")
			input.Set("action", "save")
			input.Set("target", args[0])
			input.Set("content", args[1])
			input.Set("expected", args[2])
			if len(args) > 3 {
				input.Set("user", args[3])
			}
		case "saveSoulDefinition":
			input.Set("op", "mutate")
			input.Set("action", "save-definition")
			input.Set("definition", args[0])
			input.Set("expected", args[1])
		case "restoreIdentity":
			q := h.identityRequest(stringValue(input.Get("user")))
			q.Now = new(int64(1720000000000))
			restored := h.identity.Mutate(q, []identity.Request{{Action: "restore", Target: args[0].(string), Version: args[1], Expected: args[2], Now: q.Now}}, nil)
			if restored.Error == "" {
				restored.Result = restored.Result.([]any)[0]
			}
			reply = identityWire(restored)
		case "loadIdentity":
			input.Set("op", "load")
			if len(args) > 0 {
				input.Set("user", args[0])
			}
			if len(args) > 1 {
				input.Set("mode", args[1])
			}
		case "identitySnapshot":
			input.Set("op", "snapshot")
		case "assertIdentityFileAccess":
			input.Set("op", "access")
			input.Set("path", strings.ReplaceAll(args[0].(string), "<root>", root))
			if len(args) > 1 {
				input.Set("write", args[1])
			}
			if len(args) > 2 {
				input.Set("profile", args[2])
			}
		default:
			operation := map[string]string{"identityOwner": "owner", "nextIdentityVersion": "next", "listIdentityVersions": "list", "readIdentity": "read", "getIdentity": "get"}[name]
			if operation == "" {
				t.Fatalf("unmapped captured operation %s", name)
			}
			input.Set("op", operation)
			input.Set("target", args[0])
			if len(args) > 1 {
				input.Set("user", args[1])
			}
		}
		if reply == nil {
			if input.Get("op") == "mutate" {
				input.Set("callId", name+"-"+string(j.Encode(op)))
				reply = finishDomain(h, input)
			} else {
				reply = h.privateCall(input)
			}
		}
		actual := j.New("value", reply.Get("result"))
		if name == "seedSoul" && reply.Get("error") == nil {
			actual.Set("value", nil)
		}
		if reply.Get("error") != nil {
			problem := j.New("message", reply.Get("error"))
			if reply.Get("code") == "IDENTITY_CONFLICT" {
				problem.Set("status", float64(409))
			} else if reply.Get("code") == "SOUL_VALIDATION" {
				problem.Set("status", float64(400))
			}
			actual = j.New("error", problem)
		}
		normalized, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(actual)), root, "<root>")))
		actualJSON, _ := j.Canonical(normalized)
		expectedJSON, _ := j.Canonical(op.Get("expected"))
		if err != nil || actualJSON != expectedJSON {
			t.Fatalf("%s %s: got %s, want %s (%v)", name, j.Encode(args), j.Encode(actual), j.Encode(op.Get("expected")), err)
		}
	}
	files, err := capturedFiles(root)
	actualFiles, _ := j.Canonical(files)
	// Profile normalization changes lexical path order; compare every captured file by path.
	expected := append([]any{}, fixture.Get("files").([]any)...)
	slices.SortFunc(expected, func(a, b any) int {
		return strings.Compare(a.(*j.Object).Get("path").(string), b.(*j.Object).Get("path").(string))
	})
	expectedFiles, _ := j.Canonical(expected)
	if err != nil || actualFiles != expectedFiles {
		t.Fatalf("captured revision files changed: %s, want %s (%v)", j.Encode(files), j.Encode(fixture.Get("files")), err)
	}
}

func capturedFiles(root string) ([]any, error) {
	files := []any{}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		relative, _ := filepath.Rel(root, path)
		file := j.New("path", relative)
		if entry.Type()&os.ModeSymlink != 0 {
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			file.Set("link", strings.ReplaceAll(target, root, "<root>"))
		} else {
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			file.Set("data", base64.StdEncoding.EncodeToString(data))
			file.Set("mode", float64(info.Mode().Perm()))
		}
		files = append(files, file)
		return nil
	})
	return files, err
}

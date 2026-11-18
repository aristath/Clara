package domains

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestFileWriteReplyLossRetainsThePreparedAppendAcrossOwnerReplacement(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	path := filepath.Join(t.TempDir(), "notes")
	if err := os.WriteFile(path, []byte("original"), 0640); err != nil {
		t.Fatal(err)
	}
	request := j.New("domain", "tool", "op", "write_file", "callId", "original", "args", j.New("path", path, "content", "α🐶", "append", true))
	prepared := h.privateCall(request)
	next := objectValue(prepared.Get("next"))
	if next == nil || prepared.Get("error") != nil {
		t.Fatal(string(j.Encode(prepared)))
	}
	published := finishDomain(h, next)
	if published.Get("error") != nil || published.Get("result") != "OK - wrote 3 bytes to "+path {
		t.Fatal(string(j.Encode(published)))
	}
	newer := request.Copy()
	newer.Set("callId", "newer")
	if reply := finishDomain(h, newer); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	h2 := New(root, app, "user-1", nil)
	t.Cleanup(h2.Close)
	next.Set("recovering", true)
	recovered := finishDomain(h2, next)
	if recovered.Get("error") != nil || recovered.Get("result") != published.Get("result") {
		t.Fatal(string(j.Encode(recovered)))
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "originalα🐶α🐶" {
		t.Fatalf("append replayed: %q %v", data, err)
	}
}

func TestAcceptedFileAppendSurvivesResultStringRepairWithoutRewriting(t *testing.T) {
	app := t.TempDir()
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	stringsPath := filepath.Join(app, "data/llm-strings.json")
	if err := os.WriteFile(stringsPath, j.Encode(j.New("strings", j.New())), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	path := filepath.Join(t.TempDir(), "target")
	request := j.New("domain", "tool", "op", "write_file", "callId", "append", "args", j.New("path", path, "content", "α🐶", "append", true))
	prepared := h.privateCall(request)
	reply := h.privateCall(objectValue(prepared.Get("next")))
	next := objectValue(reply.Get("next"))
	if reply.Get("error") == nil || next == nil || next.Get("accepted") != true {
		t.Fatal("accepted append lost during render failure", string(j.Encode(reply)))
	}
	if err := os.WriteFile(stringsPath, j.Encode(j.New("strings", j.New("tool_results.write_file.ok", "OK {{bytes}} {{path}}"))), 0600); err != nil {
		t.Fatal(err)
	}
	recovered := h.privateCall(next)
	if recovered.Get("error") != nil || recovered.Get("result") != "OK 3 "+path {
		t.Fatal(string(j.Encode(recovered)))
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "α🐶" {
		t.Fatalf("accepted append repeated: %q %v", data, err)
	}
}

func TestFileToolsKeepExecutionCwdAndNodeFilenameEncoding(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	cwd := t.TempDir()
	if err := os.WriteFile(filepath.Join(cwd, "\uFFFD.txt"), []byte("a😀b"), 0600); err != nil {
		t.Fatal(err)
	}
	// JSON strings retain the original lone UTF-16 unit, but Node fs uses its
	// UTF-8 replacement spelling. Keep that original spelling in result metadata.
	path, err := j.Decode([]byte(`"\ud800.txt"`))
	if err != nil {
		t.Fatal(err)
	}
	reply := h.privateCall(j.New("domain", "tool", "op", "read_file", "executionCwd", cwd, "args", j.New("path", path)))
	result := objectValue(reply.Get("result"))
	if reply.Get("error") != nil || result.Get("text") != "a😀b" || objectValue(result.Get("data")).Get("path") != path {
		t.Fatal(string(j.Encode(reply)))
	}
	if err := os.WriteFile(filepath.Join(cwd, "invalid-\xff"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	listed := h.privateCall(j.New("domain", "tool", "op", "list_directory", "executionCwd", cwd, "args", j.New("path", ".")))
	if listed.Get("error") != nil || !strings.Contains(stringValue(listed.Get("result")), "invalid-\uFFFD") {
		t.Fatal(string(j.Encode(listed)))
	}
}

func TestFileToolsProtectIdentityThroughExistingAndDanglingAliases(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for _, user := range []string{"user-1", "other"} {
		reply := finishDomain(h, j.New("domain", "identity", "op", "mutate", "action", "save", "target", "soul", "user", user, "content", "Approved "+user+" identity", "expected", 0, "callId", user))
		if reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	directory := t.TempDir()
	own := filepath.Join(h.root, "users/user-1/identity/soul/000001/SOUL-CORE.md")
	foreign := filepath.Join(h.root, "users/other/identity/soul/000001/SOUL-CORE.md")
	before, err := os.ReadFile(own)
	if err != nil {
		t.Fatal(err)
	}
	for alias, target := range map[string]string{"own": filepath.Dir(filepath.Dir(own)), "own.md": own, "foreign": filepath.Dir(filepath.Dir(foreign)), "foreign.md": foreign, "dangling.md": filepath.Join(filepath.Dir(filepath.Dir(own)), "000003.md")} {
		if err := os.Symlink(target, filepath.Join(directory, alias)); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{own, filepath.Join(directory, "own/000001/SOUL-CORE.md"), filepath.Join(directory, "own.md"), filepath.Join(directory, "own/000002.md"), filepath.Join(directory, "dangling.md")} {
		reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "write_file", j.New("path", path, "content", "Unreviewed bypass"), j.New("callId", uuid()))
		if !reply.Has("error") {
			t.Fatal("unreviewed write reached managed identity", path, string(j.Encode(reply)))
		}
	}
	for _, path := range []string{filepath.Join(directory, "foreign/000001/SOUL-CORE.md"), filepath.Join(directory, "foreign.md")} {
		reply := h.InvokeTool(t.Context(), "user-1", "read_file", j.New("path", path), j.New("callId", uuid()))
		if !strings.Contains(stringValue(reply.Get("error")), "another profile") {
			t.Fatal("file alias disclosed foreign identity", string(j.Encode(reply)))
		}
	}
	if after, err := os.ReadFile(own); err != nil || string(before) != string(after) {
		t.Fatal("denied alias write changed original", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(filepath.Dir(own)), "000003.md")); !os.IsNotExist(err) {
		t.Fatal("dangling alias created identity revision", err)
	}
	read := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_file", j.New("path", filepath.Join(directory, "own.md")), j.New("callId", "own-read"))
	if read.Has("error") || !strings.Contains(stringValue(objectValue(read.Get("result")).Get("text")), "Approved user-1 identity") {
		t.Fatal("own identity alias read rejected", string(j.Encode(read)))
	}
	ordinary := filepath.Join(directory, "ordinary.md")
	if err := os.WriteFile(ordinary, []byte("Original"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ordinary, ordinary+".alias"); err != nil {
		t.Fatal(err)
	}
	written := invokeUntilCompleted(t, h, t.Context(), "user-1", "write_file", j.New("path", ordinary+".alias", "content", "Allowed"), j.New("callId", "ordinary-write"))
	if data, err := os.ReadFile(ordinary); written.Has("error") || err != nil || string(data) != "Allowed" {
		t.Fatal("ordinary alias write rejected", string(j.Encode(written)), err)
	}
}

func TestFileToolRawTaskReadsAndModelPagesKeepDistinctCurrentContracts(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	path := filepath.Join(t.TempDir(), "result.json")
	content := string(j.Encode(j.New("text", strings.Repeat("x", 30000))))
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	raw := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_file", j.New("path", path), j.New("callId", "raw-task", "playbookId", "research"))
	if raw.Has("error") || raw.Get("result") != content {
		t.Fatal("deterministic task read was truncated", string(j.Encode(raw)))
	}
	for _, fields := range []*j.Object{j.New("playbookId", "research", "modelFacing", true), j.New()} {
		first := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_file", j.New("path", path), fields.Copy().Merge(j.New("callId", uuid())))
		result := objectValue(first.Get("result"))
		text := stringValue(result.Get("text"))
		if first.Has("error") || len(text) > 12000 || text != content[:len(text)] || contextNumber(objectValue(result.Get("data")).Get("nextOffset")) != float64(len(text)) {
			t.Fatal("model read lost bounded original content/cursor", string(j.Encode(first)))
		}
	}
	eof := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_file", j.New("path", path, "offset", len(content)), j.New("callId", "eof"))
	if result := objectValue(eof.Get("result")); eof.Has("error") || result.Get("text") != "" || objectValue(result.Get("data")).Get("nextOffset") != nil {
		t.Fatal("EOF repeated file content", string(j.Encode(eof)))
	}
	if err := os.WriteFile(path, []byte("a😀bcd"), 0600); err != nil {
		t.Fatal(err)
	}
	page := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_file", j.New("path", path, "offset", "1", "max_chars", "3"), j.New("callId", "unicode-page"))
	if result := objectValue(page.Get("result")); page.Has("error") || result.Get("text") != "😀bc" || !j.DeepEqual(result.Get("data"), j.New("path", path, "offset", float64(1), "endOffset", float64(4), "totalCharacters", float64(5), "nextOffset", float64(4))) {
		t.Fatal("Unicode tool page changed", string(j.Encode(page)))
	}
	for _, args := range []*j.Object{j.New("offset", -1), j.New("max_chars", 1.5)} {
		if reply := h.InvokeTool(t.Context(), "user-1", "read_file", args.Copy().Merge(j.New("path", path)), j.New("callId", uuid())); !reply.Has("error") {
			t.Fatal("invalid page admitted", string(j.Encode(reply)))
		}
	}
}

func TestIndependentFileToolsSurviveUnrelatedProfileStorageOutage(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := filepath.Join(t.TempDir(), "profile-storage")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	if _, err := h.sourceRoot(nil); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root, root+"-offline"); err != nil {
		t.Fatal(err)
	}
	for _, input := range []*j.Object{
		j.New("domain", "tool", "op", "list_docs", "args", j.New()),
		j.New("domain", "tool", "op", "read_doc", "args", j.New("path", "tools.md")),
		j.New("domain", "tool", "op", "list_directory", "args", j.New("path", filepath.Join(app, "docs"))),
		j.New("domain", "tool", "op", "file-page", "args", j.New("path", filepath.Join(app, "docs/tools.md"))),
	} {
		reply := h.privateCall(input)
		if reply.Get("error") != nil || reply.Get("result") == nil {
			t.Fatal("unrelated outage blocked file operation", string(j.Encode(input)), string(j.Encode(reply)))
		}
	}
	// Profile-aware raw reads still need the original storage observation for
	// identity authorization; the independent routes do not weaken that guard.
	guarded := h.privateCall(j.New("domain", "tool", "op", "read_file", "args", j.New("path", filepath.Join(app, "docs/tools.md"))))
	if guarded.Get("error") == nil {
		t.Fatal("identity source guard was bypassed")
	}
}

func TestFileReadChecksTheOpenedDescriptorAfterAliasRetargeting(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	directory := t.TempDir()
	allowed := filepath.Join(directory, "allowed")
	private := filepath.Join(root, "users/other/identity/user/000001/USER.md")
	if err := os.MkdirAll(filepath.Dir(private), 0700); err != nil {
		t.Fatal(err)
	}
	for path, value := range map[string]string{allowed: "allowed", private: "private"} {
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(directory, "alias")
	if err := os.Symlink(allowed, alias); err != nil {
		t.Fatal(err)
	}
	authorize := h.fileAccess("user-1", "", false)
	if err := authorize(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(private, alias); err != nil {
		t.Fatal(err)
	}
	text, err := readToolText(alias, authorize)
	if err == nil || !strings.Contains(err.Error(), "another profile") || text != "" {
		t.Fatalf("retargeted alias disclosed %q: %v", text, err)
	}
}

// Transferred from tools/docs.test.ts: exercise the actual native directory and
// read boundary instead of mocking the retired TS filesystem implementation.
func TestDocumentationToolsKeepExactListedMarkdownBoundary(t *testing.T) {
	app := t.TempDir()
	if err := os.MkdirAll(filepath.Join(app, "docs/history"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{"docs/README.md": "# Documentation\n\nStart here.\n", "docs/history/README.md": "# History\n", "docs/ignored.txt": "Not a document", "outside.md": "Outside documentation"} {
		if err := os.WriteFile(filepath.Join(app, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for name, target := range map[string]string{"alias.md": filepath.Join(app, "outside.md"), "alias-directory": app} {
		if err := os.Symlink(target, filepath.Join(app, "docs", name)); err != nil {
			t.Fatal(err)
		}
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	call := func(name string, args *j.Object) *j.Object {
		return h.tool("user-1", j.New("op", name, "args", args))
	}
	listed := call("list_docs", j.New())
	if listed.Get("error") != nil || listed.Get("result") != "README.md\nhistory/README.md" {
		t.Fatal(string(j.Encode(listed)))
	}
	for name, text := range map[string]string{"README.md": "# Documentation\n\nStart here.\n", "history/README.md": "# History\n"} {
		read := call("read_doc", j.New("path", name))
		if read.Get("error") != nil || read.Get("result") != text {
			t.Fatal(string(j.Encode(read)))
		}
	}
	for _, name := range []string{"missing.md", "ignored.txt", "../outside.md", filepath.Join(app, "outside.md"), "alias.md", "alias-directory/outside.md"} {
		read := call("read_doc", j.New("path", name))
		if read.Get("error") != "Unknown documentation path. Use list_docs to find available documents." {
			t.Fatal(name, string(j.Encode(read)))
		}
	}
	if err := os.Rename(filepath.Join(app, "docs"), filepath.Join(app, "unavailable")); err != nil {
		t.Fatal(err)
	}
	if reply := call("list_docs", j.New()); reply.Get("error") == nil || reply.Get("result") != nil {
		t.Fatal("unavailable documentation became an authoritative empty list", string(j.Encode(reply)))
	}
}

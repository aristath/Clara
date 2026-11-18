package settings

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"testing"
)

func TestToolExposureIsSharedAndPreservedForOlderEditors(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	owner := &Owner{}
	defer owner.Close()
	save := func(permissions *j.Object) {
		t.Helper()
		reply := owner.Call(j.New("op", "save-device", "devicePath", path, "value", j.New("toolPermissions", permissions)))
		if reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	load := func() *j.Object {
		reply := owner.Call(j.New("op", "load-device", "devicePath", path))
		return object(object(reply.Get("result")).Get("toolPermissions"))
	}
	name := "mcp__example__lookup"
	save(j.New("profiles", j.New("chat", j.New("default", "deny"), "playbooks", j.New("default", "allow")), "exposure", j.New(name, "exposed")))
	if p := load(); ToolExposureFor(p, name) != "exposed" || object(object(p.Get("profiles")).Get("chat")).Get("default") != "deny" || object(object(p.Get("profiles")).Get("playbooks")).Get("default") != "allow" {
		t.Fatal(string(j.Encode(p)))
	}
	save(j.New("profiles", j.New("chat", j.New("default", "allow"))))
	if ToolExposureFor(load(), name) != "exposed" {
		t.Fatal("older access editor erased shared exposure")
	}
	save(j.New("profiles", j.New(), "exposure", j.New()))
	if ToolExposureFor(load(), name) != "discoverable" {
		t.Fatal("explicit clearing was not saved")
	}
}

func TestToolExposureDefaultsAndNormalization(t *testing.T) {
	if ToolExposureFor(nil, "generate_image") != "exposed" || ToolExposureFor(nil, "mcp__example__lookup") != "discoverable" {
		t.Fatal("wrong shared defaults")
	}
	value := NormalizeToolPermissions(j.New("exposure", j.New(" read_file ", "exposed", "wrong", "allow"), "profiles", j.New("chat", j.New("exposure", j.New("other", "exposed")))))
	if ToolExposureFor(value, "read_file") != "exposed" || object(value.Get("exposure")).Has("wrong") || object(object(value.Get("profiles")).Get("chat")).Has("exposure") {
		t.Fatal(string(j.Encode(value)))
	}
	value.Set("exposure", j.New("generate_image", "discoverable"))
	if ToolExposureFor(value, "generate_image") != "discoverable" {
		t.Fatal("cannot make a default-exposed tool discoverable")
	}
}

func TestStoredPerAgentExposureDoesNotBlockSettingsLoad(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	data := j.New("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "allow", "tools", j.New("read_file", "deny"), "exposure", j.New()))))
	if err := os.WriteFile(path, j.Encode(data), 0600); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	defer owner.Close()
	reply := owner.Call(j.New("op", "load-device", "devicePath", path))
	if reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	permissions := object(object(reply.Get("result")).Get("toolPermissions"))
	profile := object(object(permissions.Get("profiles")).Get("chat"))
	if profile.Has("exposure") || object(profile.Get("tools")).Get("read_file") != "deny" {
		t.Fatal(string(j.Encode(reply)))
	}
}

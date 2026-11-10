package settings

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"path/filepath"
	"testing"
)

func TestToolExposureIsIndependentAndPreservedForOlderEditors(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	owner := &Owner{}
	defer owner.Close()
	save := func(profile *j.Object) {
		t.Helper()
		reply := owner.Call(j.New("op", "save-device", "devicePath", path, "value", j.New("toolPermissions", j.New("profiles", j.New("chat", profile)))))
		if reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	load := func() *j.Object {
		reply := owner.Call(j.New("op", "load-device", "devicePath", path))
		return object(object(object(object(reply.Get("result")).Get("toolPermissions")).Get("profiles")).Get("chat"))
	}
	save(j.New("default", "allow", "tools", j.New("mcp__example__lookup", "deny"), "exposure", j.New("mcp__example__lookup", "exposed")))
	if p := load(); object(p.Get("tools")).Get("mcp__example__lookup") != "deny" || ToolExposureFor(p, "chat", "mcp__example__lookup") != "exposed" {
		t.Fatal(string(j.Encode(p)))
	}
	save(j.New("default", "deny", "tools", j.New("mcp__example__lookup", "allow")))
	if p := load(); object(p.Get("tools")).Get("mcp__example__lookup") != "allow" || ToolExposureFor(p, "chat", "mcp__example__lookup") != "exposed" {
		t.Fatal("older editor erased exposure", string(j.Encode(p)))
	}
	save(j.New("default", "allow", "tools", j.New(), "exposure", j.New()))
	if ToolExposureFor(load(), "chat", "mcp__example__lookup") != "discoverable" {
		t.Fatal("explicit clearing was not saved")
	}
}

func TestToolExposureDefaultsAndNormalization(t *testing.T) {
	for _, id := range []string{"chat", "playbooks", "inner_thought", "inner_autonomy"} {
		expected := "exposed"
		if id == "playbooks" {
			expected = "discoverable"
		}
		if ToolExposureFor(nil, id, "generate_image") != expected || ToolExposureFor(nil, id, "mcp__example__lookup") != "discoverable" {
			t.Fatal(id)
		}
	}
	profile := object(object(NormalizeToolPermissions(j.New("profiles", j.New("chat", j.New("exposure", j.New(" read_file ", "exposed", "wrong", "allow"))))).Get("profiles")).Get("chat"))
	if ToolExposureFor(profile, "chat", "read_file") != "exposed" || object(profile.Get("exposure")).Has("wrong") {
		t.Fatal(string(j.Encode(profile)))
	}
	profile.Set("exposure", j.New("generate_image", "discoverable"))
	if ToolExposureFor(profile, "chat", "generate_image") != "discoverable" {
		t.Fatal("cannot hide a default-exposed tool behind discovery")
	}
}

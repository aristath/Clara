package core

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfigurationAndCredentialReadsPreserveFiles(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "runtime.json")
	if err := os.WriteFile(config, []byte(`{"server":{"hostname":"::1","port":"3000","legacyPort":"3002"},"other":"retained"}`), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "runtime-link.json")
	if err := os.Symlink(config, link); err != nil {
		t.Fatal(err)
	}
	value, err := LoadConfig(link)
	if err != nil || value.Address != "[::1]:3000" || value.Legacy.String() != "http://127.0.0.1:3002" {
		t.Fatalf("configuration: %+v, %v", value, err)
	}
	credential := filepath.Join(dir, "service-auth.json")
	if ServiceAuthToken(credential) != "" {
		t.Fatal("missing credential acquired authority")
	}
	if _, err := os.Stat(credential); !os.IsNotExist(err) {
		t.Fatal("credential was bootstrapped", err)
	}
	for _, sample := range []struct{ data, token string }{
		{`{"token":"  supplied-key  "}`, "supplied-key"},
		{`{"token":3}`, ""}, {`{"token":`, ""},
		{`{"token":"canonical-key","Token":"unrelated metadata"}`, "canonical-key"},
		{`{"Token":"not the canonical field"}`, ""},
		{`{"token":"repaired-key"}`, "repaired-key"},
	} {
		if err := os.WriteFile(credential, []byte(sample.data), 0600); err != nil {
			t.Fatal(err)
		}
		if got := ServiceAuthToken(credential); got != sample.token {
			t.Fatal("credential repair/normalization", got)
		}
		if got, _ := os.ReadFile(credential); string(got) != sample.data {
			t.Fatal("reader changed the supplied record")
		}
	}
}

func TestConfigurationCannotCreateAForwardingLoop(t *testing.T) {
	path := filepath.Join(t.TempDir(), "runtime.json")
	for _, input := range []string{
		`{"server":{"port":3000,"legacyPort":3000}}`,
		`{"server":{"port":3000}}`,
		`{"server":{"port":3000,"legacyPort":0}}`,
		`{"server":{"port":3000.5,"legacyPort":3002}}`,
	} {
		if err := os.WriteFile(path, []byte(input), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadConfig(path); err == nil {
			t.Fatal("accepted unusable listener/upstream", input)
		}
	}
}

func TestEquivalentNumericPortRepresentations(t *testing.T) {
	path := filepath.Join(t.TempDir(), "runtime.json")
	for _, port := range []string{`3000`, `"3000"`, `3000.0`, `3e3`, `" 03000 "`, `"+3000"`} {
		if err := os.WriteFile(path, []byte(`{"server":{"hostname":"127.0.0.1","port":`+port+`,"legacyPort":3002.0}}`), 0600); err != nil {
			t.Fatal(err)
		}
		config, err := LoadConfig(path)
		if err != nil || config.Address != "127.0.0.1:3000" || config.Legacy.Host != "127.0.0.1:3002" {
			t.Fatal(port, config, err)
		}
	}
}

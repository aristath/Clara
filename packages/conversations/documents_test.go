package conversations

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDocumentReferencesAndNotificationSnapshotsShareTheirSourceGuard(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "chats")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	text, err := Serialize(testChat())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "chat.md"), []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	var owner Owner
	owner.push = newPushDeliveryRuntime(New(), nil, nil, false)
	defer owner.push.stopAuth()
	visits := 0
	if err := owner.Documents(directory, func(chat *Object) error { visits++; return nil }); err != nil || visits != 1 {
		t.Fatal(visits, err)
	}
	checkpoint := owner.Checkpoint()
	if len(obj(obj(checkpoint.Get("guard")).Get("directories")).Keys()) == 0 {
		t.Fatal("Sender snapshot overwrote the reference reader's observations")
	}
	if err := os.Rename(directory, directory+".held"); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(directory+".held", directory)
	owner.Checkpoint()
	if err := owner.Documents(directory, func(*Object) error { t.Fatal("Missing original source was visited"); return nil }); err == nil {
		t.Fatal("Missing original source became an empty reference inventory")
	}
}

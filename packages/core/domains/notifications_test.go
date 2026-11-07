package domains

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	auth "github.com/aristath/go-auth"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNotificationHTTPMatchesActualTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/notification-http-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Now   int64
		Cases []struct {
			Name, Method, Path, Cookie string
			Body, Value                json.RawMessage
			Status                     int
			Cache                      *string
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	owner := auth.NewOwner(root, "push-one")
	defer owner.Close()
	for _, user := range []string{"push-one", "push-two"} {
		if reply := owner.Call("ensureUserDir", j.New("user", user)); reply.Has("error") {
			t.Fatal(reply)
		}
	}
	if reply := owner.Call("saveProfiles", j.New("profiles", []any{j.New("id", "push-one", "label", "One"), j.New("id", "push-two", "label", "Two")})); reply.Has("error") {
		t.Fatal(reply)
	}
	appRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(appRoot, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	config, err := j.Decode(fixture.Cases[0].Value)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appRoot, "data/firebase.json"), j.Encode(config.(*j.Object).Without("ready")), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root, appRoot, "push-one", nil)
	h.ConfigureNotifications(filepath.Join(root, "no-provider-credential"), func(_ context.Context, op string, fields *j.Object) (*j.Object, error) {
		return owner.Call(op, fields), nil
	})
	defer h.Close()
	for _, sample := range fixture.Cases {
		t.Run(sample.Name, func(t *testing.T) {
			r := httptest.NewRequest(sample.Method, sample.Path, bytes.NewReader(sample.Body))
			r.Header.Set("Cookie", sample.Cookie)
			r = r.WithContext(WithConversationTime(r.Context(), time.UnixMilli(fixture.Now)))
			w := httptest.NewRecorder()
			if !h.Serve(w, r, "push-one", false) {
				t.Fatal("notification route fell through")
			}
			want, err := j.Decode(sample.Value)
			if err != nil {
				t.Fatal(err)
			}
			got, err := j.Decode(w.Body.Bytes())
			cache := ""
			if sample.Cache != nil {
				cache = *sample.Cache
			}
			if w.Code != sample.Status || err != nil || !j.DeepEqual(got, want) || w.Header().Get("Cache-Control") != cache {
				t.Fatalf("got %d %s cache=%q; want %d %s cache=%q", w.Code, w.Body.String(), w.Header().Get("Cache-Control"), sample.Status, string(sample.Value), cache)
			}
		})
	}
}

func TestNotificationSupervisorMirrorsAcceptedOutcomeWithUnavailableSource(t *testing.T) {
	root := t.TempDir()
	var retained *j.Object
	h := New(root, root, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("unexpected effect %s", action)
		}
		retained, _ = args.(*j.Object)
		return nil, nil
	})
	defer h.Close()
	identity, err := storage.SnapshotDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	h.source, h.restored = &applicationSource{DirectoryIdentity: *identity}, true
	settlement := j.New("command", "settle", "directory", filepath.Join(root, "users/user-1"), "messageId", 1)
	h.conversations.Observe(j.New("guard", j.New("directories", j.New(root, identity.ID), "files", j.New()), "push", j.New("running", true, "pending", j.New("user-1", settlement))))
	if err := os.Rename(root, root+".retained"); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(root+".retained", root)
	if _, err := h.notificationRuntime(context.Background(), "resume"); err == nil {
		t.Fatal("missing source was admitted")
	}
	conversation, _ := retained.Get("conversation").(*j.Object)
	push, _ := conversation.Get("push").(*j.Object)
	pending, _ := push.Get("pending").(*j.Object)
	if !j.DeepEqual(pending.Get("user-1"), settlement) || !j.DeepEqual(retained.Get("source"), wireObject(identity)) {
		t.Fatal("accepted outcome or original source identity not mirrored", string(j.Encode(retained)))
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("source recreated during retention", err)
	}
}

func TestNotificationCloseMirrorsAcceptedOutcomeUntilLocalSettlementRecovers(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "users/user-1")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	initial := New(root, root, "user-1", nil)
	registered, err := initial.notificationQuery(j.New("command", "register", "directory", directory, "chatDirectory", filepath.Join(directory, "chats"), "profiles", []any{directory}, "userId", "user-1", "cookie", "user-1.9999999999999.fixture", "input", j.New("id", "fixture_installation_1234", "fid", "fixture_firebase_installation", "platform", "web", "userId", "user-1")))
	if err != nil {
		t.Fatal(err)
	}
	posted, err := initial.notificationQuery(j.New("command", "post", "directory", filepath.Join(directory, "chats"), "message", "A durable notice", "key", "notice", "now", 1000))
	if err != nil {
		t.Fatal(err)
	}
	message, _ := posted.(*j.Object)
	result := j.New("command", "settle", "directory", directory, "subscription", registered, "messageId", message.Get("messageId"), "now", 1000)
	checkpoint := initial.conversations.Checkpoint()
	initial.Close()
	checkpoint.Set("push", j.New("running", true, "pending", j.New("user-1", result)))
	path := filepath.Join(directory, "push.json")
	if err := os.Rename(path, path+".retained"); err != nil {
		t.Fatal(err)
	}
	seenPending := false
	h := New(root, root, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		state, _ := args.(*j.Object)
		conversation, _ := state.Get("conversation").(*j.Object)
		push, _ := conversation.Get("push").(*j.Object)
		pending, _ := push.Get("pending").(*j.Object)
		if pending.Has("user-1") && !seenPending {
			seenPending = true
			if err := os.Rename(path+".retained", path); err != nil {
				t.Fatal(err)
			}
		}
		return nil, nil
	})
	identity, err := storage.SnapshotDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	h.source = &applicationSource{DirectoryIdentity: *identity}
	h.restored = true
	h.notificationConfig = j.New("root", root, "defaultUser", "user-1", "credentialPath", filepath.Join(root, "missing"))
	h.notificationDone = make(chan struct{})
	close(h.notificationDone)
	h.conversations.Observe(checkpoint)
	h.conversations.NotificationRuntime(h.notificationConfig, "resume", nil)
	h.Close()
	if !seenPending {
		t.Fatal("shutdown did not retain the accepted outcome before repair")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := j.Decode(data)
	if err != nil || rows.([]any)[0].(*j.Object).Get("afterId") != message.Get("messageId") {
		t.Fatal("shutdown did not complete accepted settlement", string(data), err)
	}
}

package domains

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSharedMediaHTTPKeepsOwnerVisibilityPrivacyEditsAndCollisionPrecedence(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("shared media invoked inference") })
	publish := func(user, id, mime, source, tool string) {
		t.Helper()
		_, err := h.media.Publish(filepath.Join(h.root, "users", user, "assets"), bytes.NewBufferString(user+":"+id), media.Record{"id": id, "filename": id, "mimeType": mime, "source": source, "provenance": media.Record{"tool": tool, "prompt": "Expanded identity. A quiet garden. Watercolour.", "session_id": "PRIVATE_SESSION", "job_id": "PRIVATE_JOB", "parameters": media.Record{"prompt": "A quiet garden.", "private_thought": "PRIVATE_THOUGHT"}}}, 1000)
		if err != nil {
			t.Fatal(err)
		}
	}
	publish("user-1", "own", "image/png", "upload", "")
	publish("clara", "expression", "image/png", "tool", "generate_image")
	for _, row := range []struct{ id, mime, source, tool string }{
		{"private-upload", "image/png", "upload", "generate_image"}, {"private-doc", "text/plain", "tool", "generate_image"}, {"inspected", "image/png", "tool", "view_image"}, {"attached", "image/png", "tool", "attach_image"}, {"legacy", "image/png", "tool", ""},
	} {
		publish("clara", row.id, row.mime, row.source, row.tool)
	}
	call := func(method, path, body, user string) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, path, strings.NewReader(body)), user, false) {
			t.Fatal("media escaped native owner", path)
		}
		return w
	}
	decode := func(w *httptest.ResponseRecorder) *j.Object {
		t.Helper()
		value, err := j.Decode(w.Body.Bytes())
		if err != nil || w.Code != 200 {
			t.Fatal(w.Code, w.Body.String(), err)
		}
		return objectValue(value)
	}
	page := decode(call("GET", "/api/media", "", "user-1"))
	if contextNumber(page.Get("total")) != 2 {
		t.Fatal("shared inventory admitted private input", string(j.Encode(page)))
	}
	for _, path := range []string{"/api/media?source=generated&limit=1", "/api/media?source=uploaded"} {
		page := decode(call("GET", path, "", "user-1"))
		rows := values(page.Get("items"))
		want := "expression"
		if strings.Contains(path, "uploaded") {
			want = "own"
		}
		if len(rows) != 1 || objectValue(rows[0]).Get("id") != want {
			t.Fatal("filter/paging changed shared scope", path, string(j.Encode(page)))
		}
	}
	details := decode(call("GET", "/api/media/expression?meta=1", "", "user-1"))
	if strings.Contains(string(j.Encode(details)), "PRIVATE_") || objectValue(details.Get("generationRequest")).Get("prompt") != "Expanded identity. A quiet garden. Watercolour." {
		t.Fatal("shared details leaked private provenance or lost requested prompt", string(j.Encode(details)))
	}
	for _, id := range []string{"private-upload", "private-doc", "inspected", "attached", "legacy"} {
		if w := call("GET", "/api/media/"+id+"?meta=1", "", "user-1"); w.Code != 404 {
			t.Fatal("private input exposed", id, w.Code)
		}
	}
	for _, method := range []string{"GET", "PATCH", "DELETE"} {
		if w := call(method, "/api/media/expression?meta=1", `{"description":"Not mine"}`, "user-2"); w.Code != 404 {
			t.Fatal("another profile accessed expression", method, w.Code, w.Body.String())
		}
	}
	updated := decode(call("PATCH", "/api/media/expression", `{"filename":"changed.png","description":"A quiet place","people":["Clara"],"tags":["garden"]}`, "user-1"))
	if updated.Get("origin") != "clara-subconscious" || updated.Get("description") != "A quiet place" {
		t.Fatal("shared edit changed ownership", string(j.Encode(updated)))
	}
	original, err := h.media.Run(media.Record{"op": "get", "directory": filepath.Join(h.root, "users/clara/assets"), "id": "expression"})
	if err != nil || !strings.Contains(string(j.Encode(orderedMedia(original))), "PRIVATE_THOUGHT") {
		t.Fatal("public edit erased private original", original, err)
	}
	if _, err := os.Stat(filepath.Join(h.root, "users/user-1/assets/expression.meta.json")); !os.IsNotExist(err) {
		t.Fatal("shared edit copied metadata to viewer", err)
	}
	for _, row := range []struct{ id, mime, tool string }{{"movie", "video/mp4", "generate_video"}, {"audio", "audio/wav", "generate_speech"}, {"stitched", "video/mp4", "media_stitch_videos"}, {"edited", "image/png", "edit_image"}} {
		publish("clara", row.id, row.mime, "tool", row.tool)
		if w := call("GET", "/api/media/"+row.id+"?meta=1", "", "user-1"); w.Code != 200 {
			t.Fatal("filename controlled generated sharing", row, w.Code, w.Body.String())
		}
	}
	if w := call("GET", "/api/assets/expression", "", "user-1"); w.Code != 200 || w.Body.String() != "clara:expression" {
		t.Fatal("shared original bytes unavailable", w.Code, w.Body.String())
	}
	publish("user-1", "expression", "image/png", "upload", "")
	if w := call("GET", "/api/assets/expression", "", "user-1"); w.Code != 200 || w.Body.String() != "user-1:expression" {
		t.Fatal("owned collision unavailable", w.Code, w.Body.String())
	}
	if row := decode(call("GET", "/api/media/expression?meta=1", "", "user-1")); row.Get("origin") == "clara-subconscious" {
		t.Fatal("shared collision outranked owned record", string(j.Encode(row)))
	}
	decode(call("PATCH", "/api/media/expression", `{"filename":"managed-own.png"}`, "user-1"))
	row, err := h.media.Run(media.Record{"op": "get", "directory": filepath.Join(h.root, "users/clara/assets"), "id": "expression"})
	if err != nil || objectValue(orderedMedia(row)).Get("filename") != "changed.png" {
		t.Fatal("owned collision edited shared original", row, err)
	}
}

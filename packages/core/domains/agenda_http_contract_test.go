package domains

import (
	"bytes"
	j "github.com/aristath/go-storage/jsonvalue"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestAgendaHTTPKeepsDateInputsPreviewAndTodoPaging(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	call := func(method, path, raw string, status int) *j.Object {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, path, strings.NewReader(raw)), "user-1", false) || w.Code != status {
			t.Fatal(method, path, w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return objectValue(value)
	}
	preview := func(input *j.Object) *j.Object {
		return call("POST", "/api/calendar/preview", string(j.Encode(input)), 200)
	}
	at := j.New("year", 2026, "month", 3, "day", 28, "hour", 12, "timeZone", "Europe/Athens")
	day := preview(j.New("at", at, "duration", "P1D"))
	hours := preview(j.New("at", at, "duration", "PT24H"))
	if contextNumber(day.Get("endEpochMs"))-contextNumber(day.Get("startEpochMs")) != 23*3600000 || contextNumber(hours.Get("endEpochMs"))-contextNumber(hours.Get("startEpochMs")) != 24*3600000 {
		t.Fatal("calendar day became elapsed hours", string(j.Encode(day)), string(j.Encode(hours)))
	}
	inclusive := preview(j.New("at", j.New("year", 2026, "month", 3, "day", 28, "timeZone", "Europe/Athens"), "endAt", j.New("year", 2026, "month", 3, "day", 30, "timeZone", "Europe/Athens"), "allDay", true))
	if inclusive.Get("duration") != "P3D" || objectValue(inclusive.Get("endAt")).Get("day") != float64(31) || objectValue(inclusive.Get("displayEndAt")).Get("day") != float64(30) {
		t.Fatal("inclusive editor date changed", string(j.Encode(inclusive)))
	}
	shifted := preview(j.New("at", "29/03/2026 03:30"))
	if objectValue(shifted.Get("at")).Get("hour") != float64(4) {
		t.Fatal("DST gap did not recover", string(j.Encode(shifted)))
	}
	call("GET", "/api/calendar?from=1", "", 400)
	call("GET", "/api/calendar?from=2&to=1", "", 400)
	input := j.New("title", " Event ", "at", at, "duration", "PT01H", "recurrence", j.New("frequency", "yearly", "byMonth", []any{"02"}, "until", "2027-12-31T10:00"), "metadata", j.New("calendarSync", j.New("uid", "keep-me")))
	normalized := call("POST", "/api/calendar/normalize", string(j.Encode(input)), 200)
	if normalized.Get("title") != "Event" || normalized.Get("duration") != "PT1H" || normalized.Has("id") || !j.DeepEqual(normalized.Get("metadata"), input.Get("metadata")) || !j.DeepEqual(objectValue(normalized.Get("recurrence")).Get("byMonth"), []any{"2"}) {
		t.Fatal("normalization changed canonical event", string(j.Encode(normalized)))
	}
	again := call("POST", "/api/calendar/normalize", string(j.Encode(normalized)), 200)
	if !j.DeepEqual(normalized, again) {
		t.Fatal("normalization was not idempotent")
	}
	call("POST", "/api/calendar/normalize", `{"title":"","at":{}}`, 400)
	for index := range 4 {
		call("POST", "/api/todos", string(j.Encode(j.New("title", "Task "+j.String(float64(index)), "sortOrder", 4-index, "tags", []any{"find"}))), 201)
	}
	first := call("GET", "/api/todos?limit=2&q=find&done=false", "", 200)
	rows := values(first.Get("todos"))
	if len(rows) != 2 || objectValue(rows[0]).Get("id") != float64(4) || objectValue(rows[1]).Get("id") != float64(3) || !truthy(first.Get("nextCursor")) {
		t.Fatal("todo paging order changed", string(j.Encode(first)))
	}
	second := call("GET", "/api/todos?limit=2&q=find&done=false&cursor="+url.QueryEscape(stringValue(first.Get("nextCursor"))), "", 200)
	rows = values(second.Get("todos"))
	if len(rows) != 2 || objectValue(rows[0]).Get("id") != float64(2) || objectValue(rows[1]).Get("id") != float64(1) || second.Get("nextCursor") != nil {
		t.Fatal("todo continuation changed", string(j.Encode(second)))
	}
	before := call("GET", "/api/todos", "", 200)
	for _, limit := range []string{"banana", "NaN", "Infinity", "-Infinity", "1e400"} {
		call("GET", "/api/todos?limit="+limit, "", 400)
	}
	for _, order := range []string{"1e400", "-1e400"} {
		raw := `{"title":"Invalid","sortOrder":` + order + `}`
		call("POST", "/api/todos", raw, 400)
		call("PATCH", "/api/todos/1", raw, 400)
		call("PATCH", "/api/todos/999", raw, 404)
	}
	if after := call("GET", "/api/todos", "", 200); !bytes.Equal(j.Encode(before), j.Encode(after)) {
		t.Fatal("invalid numeric input changed tasks")
	}
	call("POST", "/api/todos", `{"title":"Late local date","dueAt":"2026-01-01 23:30"}`, 201)
	call("POST", "/api/todos", `{"title":"Next local day","dueAt":"2026-01-02 00:30"}`, 201)
	page := call("GET", "/api/calendar?from=2026-01-01&to=2026-01-01", "", 200)
	entries := values(page.Get("entries"))
	if len(entries) != 1 || objectValue(entries[0]).Get("title") != "Late local date" || page.Get("timeZone") != "Europe/Athens" {
		t.Fatal("date-string range escaped configured timezone", string(j.Encode(page)))
	}
}

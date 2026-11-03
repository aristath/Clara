package conversations

import (
	"github.com/aristath/go-storage/jsonvalue"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestArchiveUsesWholeSecondsWithoutChangingMessageWords(t *testing.T) {
	chat := testChat()
	message := obj(arr(chat.Get("messages"))[0])
	message.Set("created_at", float64(1234))
	message.Set("finalized_at", float64(1999))
	message.Set("reaction_created_at", float64(2345))
	literal := "The quoted time was 2026-10-30T06:15:00.123Z."
	message.Set("content", New("version", 1, "parts", []any{New("type", "text", "text", literal)}))
	text, err := Serialize(chat)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(text, `"created_at":"1970-01-01T00:00:01Z"`) || !strings.Contains(text, literal) {
		t.Fatal("Expected second-precision provenance and untouched authored text")
	}
	decoded, err := Parse(text)
	if err != nil {
		t.Fatal(err)
	}
	saved := obj(arr(decoded.Get("messages"))[0])
	if saved.Get("created_at") != float64(1000) || saved.Get("finalized_at") != float64(1000) || saved.Get("reaction_created_at") != float64(2000) {
		t.Fatalf("Saved message timestamps retained subsecond precision: %s", Encode(saved))
	}
}

func TestPredecessor(t *testing.T) {
	data, e := os.ReadFile("testdata/predecessor.json")
	if e != nil {
		t.Fatal(e)
	}
	values, e := Decode(data)
	if e != nil {
		t.Fatal(e)
	}
	for i, v := range arr(values) {
		fixture := obj(v)
		t.Run(jsonvalue.String(float64(i))+"_"+str(fixture.Get("op")), func(t *testing.T) {
			request := obj(clone(fixture.Get("input")))
			request.Set("op", fixture.Get("op"))
			result, err := Run(request)
			if fixture.Has("error") {
				if err == nil || err.Error() != fixture.Get("error") {
					t.Fatalf("got %v; want %s", err, fixture.Get("error"))
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(comparable(result), comparable(fixture.Get("value"))) {
				t.Fatalf("got %s\nwant %s", Encode(result), Encode(fixture.Get("value")))
			}
		})
	}
}

func TestLocalDateCompatibleDisambiguation(t *testing.T) {
	for _, c := range []struct{ zone, civil, expected string }{
		{"Europe/Athens", "2026-10-25T03:30:00", "2026-10-25T00:30:00Z"},
		{"Europe/Athens", "2026-03-29T03:30:00", "2026-03-29T01:30:00Z"},
		{"America/New_York", "2026-11-01T01:30:00", "2026-11-01T05:30:00Z"},
		{"America/New_York", "2026-03-08T02:30:00", "2026-03-08T07:30:00Z"},
		{"Pacific/Apia", "2011-12-30T12:00:00", "2011-12-30T22:00:00Z"},
	} {
		t.Run(c.zone+"/"+c.civil, func(t *testing.T) {
			zone, e := time.LoadLocation(c.zone)
			if e != nil {
				t.Fatal(e)
			}
			civil, e := time.Parse("2006-01-02T15:04:05", c.civil)
			if e != nil {
				t.Fatal(e)
			}
			if got := localDate(civil, zone).UTC().Format(time.RFC3339); got != c.expected {
				t.Fatalf("got %s; want %s", got, c.expected)
			}
		})
	}
}

func comparable(value any) any {
	switch v := value.(type) {
	case *Object:
		if v == nil {
			return nil
		}
		m := map[string]any{}
		for _, k := range v.Keys() {
			m[k] = comparable(v.Get(k))
		}
		return m
	case []any:
		a := []any{}
		for _, v := range v {
			a = append(a, comparable(v))
		}
		return a
	}
	return value
}

func TestQueuedContentCompletion(t *testing.T) {
	chat := testChat()
	chat.Set("messages", []any{})
	header, err := Serialize(chat)
	if err != nil {
		t.Fatal(err)
	}
	queued := section("queued", New("id", 1, "version", 3), "") +
		section("queued-part", New("type", "text"), "First") +
		section("queued-part", New("type", "external_context", "source", "web", "label", " "), "Page 🌿")
	want := `{"version":3,"parts":[{"type":"text","text":"First"},{"type":"external_context","source":"web","label":"External context","text":"Page 🌿","capturedAt":0,"untrusted":true}]}`
	for _, c := range []struct{ name, suffix string }{
		{"EOF", ""},
		{"note", section("note", New(), "Retained note")},
		{"another queue record", section("queued", New("id", 2, "version", 1), "")},
		{"record without inline content", section("queued", New("id", 2, "content", "unchanged"), "")},
		{"action", section("action", New("id", "job"), "")},
		{"message", section("message", New("id", 1, "role", "user", "created_at", "1970-01-01T00:00:01.000Z"), "Message") + "<!-- clara:end-message -->\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			parsed, err := Parse(header + queued + c.suffix)
			if err != nil {
				t.Fatal(err)
			}
			rows := obj(obj(parsed.Get("state")).Get("queue"))
			if got := obj(rows.Get("1")).Get("content"); got != want {
				t.Fatalf("got %s; want %s", got, want)
			}
			if c.name == "another queue record" && obj(rows.Get("2")).Get("content") != `{"version":1,"parts":[]}` {
				t.Fatal("lost empty queued content")
			}
			if c.name == "record without inline content" && obj(rows.Get("2")).Get("content") != "unchanged" {
				t.Fatal("changed existing content")
			}
		})
	}
	badPart := section("queued-part", New("type", "unknown"), "")
	_, err = Parse(header + queued + badPart + section("unknown", New(), ""))
	if err == nil || err.Error() != "Invalid chat part" {
		t.Fatalf("changed part validation order: %v", err)
	}
}

func TestIncompleteBlockMetadataReturnsErrorWithoutPanicking(t *testing.T) {
	for _, text := range []string{"<!-- clara:chat -->\n{}\n", "<!-- clara:queued -->\n{\"id\":1}\n"} {
		if _, err := Blocks(text); err == nil {
			t.Fatal("incomplete block was accepted")
		}
	}
}

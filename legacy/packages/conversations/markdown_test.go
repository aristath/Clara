package conversations

import (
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

func TestArchivePreservesLiteralMarkersSpeechAlternativesAndRepairLocations(t *testing.T) {
	for _, literal := range []string{"", "\n", "\r\n", "<think></think>", "before<think>unfinished", " text \n\n", "<!-- clara:message -->", "\\<!-- clara:end-message -->", "\\\\<!-- clara:part -->", "```json\n<!-- clara:message -->\n{}\n```\nΕλληνικά 🌿"} {
		chat := testChat()
		part := New("type", "text", "source", "speech", "text", literal, "transcriptions", []any{New("deviceId", "a", "label", "Jabra", "text", "Meet Mary."), New("deviceId", "b", "label", "Plantronics", "text", "Meet Marie.")})
		obj(arr(chat.Get("messages"))[0]).Set("content", New("version", 2, "parts", []any{part}))
		encoded, err := Serialize(chat)
		if err != nil {
			t.Fatal(err)
		}
		restored, err := Parse(encoded)
		if err != nil || !reflect.DeepEqual(comparable(chat), comparable(restored)) {
			t.Fatal("archive changed literal text or microphone alternatives", encoded, err)
		}
		for _, broken := range []string{strings.Replace(encoded, "clara:chat", "clara:unknown", 1), strings.Replace(encoded, "<!-- clara:end-message -->\n", "", 1), strings.Replace(encoded, `"id":1`, `"id":`, 1)} {
			if _, err := Parse(broken); err == nil {
				t.Fatal("damaged archive accepted", broken)
			}
		}
		obj(arr(chat.Get("messages"))[0]).Set("session_id", "other")
		if _, err := Serialize(chat); err == nil {
			t.Fatal("cross-session message serialized")
		}
	}
}

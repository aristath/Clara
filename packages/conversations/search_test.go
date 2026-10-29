package conversations

import "testing"

func TestVisibleTextFenceBoundaries(t *testing.T) {
	for _, c := range []struct{ name, input, want string }{
		{"three spaces", "   ~~~\n<think>literal</think>\n   ~~~\n<think>hidden</think>visible", "   ~~~\n<think>literal</think>\n   ~~~\nvisible"},
		{"four spaces", "    ~~~\n<think>hidden</think>\n    ~~~\nvisible", "    ~~~\n\n    ~~~\nvisible"},
		{"tab indentation", "\t~~~\n<think>hidden</think>\n\t~~~\nvisible", "\t~~~\n\n\t~~~\nvisible"},
		{"CR is not LF", "before\r~~~\n<think>hidden</think>\n    ~~~", "before\r~~~\n\n    ~~~"},
		{"Unicode separator is not LF", "before\u2028~~~\n<think>hidden</think>\n    ~~~", "before\u2028~~~\n\n    ~~~"},
		{"inline code", "`<think>literal</think>` <think>hidden</think>visible", "`<think>literal</think>` visible"},
		{"escaped opening fence", "\\~~~\n<think>hidden</think>", "\\~~~\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := visibleText(c.input); got != c.want {
				t.Fatalf("got %q; want %q", got, c.want)
			}
		})
	}
}

func TestSearchRankingAndStableTies(t *testing.T) {
	message := func(id, created int, text string) *Object {
		return New("id", id, "created_at", created, "role", "user", "state", "final", "content", New("parts", []any{New("type", "text", "text", text)}))
	}
	chat := func(id string, messages ...any) *Object {
		return New("metadata", New("id", id, "name", id, "meta", New()), "messages", messages)
	}
	first := message(30, 200, "pasta basil")
	obj(first.Get("content")).Set("parts", []any{New("type", "text", "text", "pasta basil"), New("type", "image", "assetId", "image", "filename", "basil.png", "mimeType", "image/png")})
	private := chat("private", message(999, 999, "pasta basil"))
	obj(private.Get("metadata")).Set("meta", New("privacy", New("private", true)))
	streaming := message(999, 999, "pasta basil")
	streaming.Set("state", "streaming")
	chats := []any{
		chat("first", message(10, 100, "pasta basil"), message(20, 200, "pasta basil"), first, message(40, 300, "pasta"), streaming),
		chat("second", message(30, 200, "pasta basil")),
		private,
	}
	got := Search(chats, "pasta basil", New("limit", 3))
	if len(got) != 3 {
		t.Fatalf("got %d results", len(got))
	}
	for i, expected := range []struct {
		id      float64
		session string
	}{{30, "first"}, {30, "second"}, {20, "first"}} {
		row := obj(got[i])
		if row.Get("messageId") != expected.id || row.Get("sessionId") != expected.session || row.Get("score") != float64(1) {
			t.Fatalf("unexpected rank %d: %s", i, Encode(row))
		}
	}
	attachments := obj(got[0]).Get("attachments")
	if string(Encode(attachments)) != `[{"type":"image","assetId":"image","filename":"basil.png","mimeType":"image/png"}]` {
		t.Fatalf("changed attachment projection: %s", Encode(attachments))
	}
	all := Search(chats, "pasta basil", New("limit", 20))
	if len(all) != 5 || obj(all[4]).Get("messageId") != float64(40) || obj(all[4]).Get("score") != 0.5 {
		t.Fatalf("changed score ordering or filtering: %s", Encode(all))
	}
}

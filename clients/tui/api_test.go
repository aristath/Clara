package main

import "testing"

func TestDisplayText(t *testing.T) {
	content := MessageContent{
		Version: 1,
		Parts: []MessagePart{
			{Type: "text", Text: "hello"},
			{Type: "image", Filename: "photo.png"},
		},
	}
	got := DisplayText(content)
	want := "hello\n[Image: photo.png]"
	if got != want {
		t.Fatalf("DisplayText() = %q, want %q", got, want)
	}
}

func TestTruncate(t *testing.T) {
	got := truncate("abcdef", 4)
	if got != "abc…" {
		t.Fatalf("truncate() = %q", got)
	}
}

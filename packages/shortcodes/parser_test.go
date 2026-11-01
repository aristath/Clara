package shortcodes

import (
	"crypto/sha256"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"strings"
	"testing"
)

func TestParserPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/parser.json")
	if err != nil {
		t.Fatal(err)
	}
	v, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	root := object(v)
	count := 0
	for _, raw := range array(root.Get("cases")) {
		c := object(raw)
		input := text(c.Get("text"))
		normal := truth(c.Get("normal"))
		for _, rawTrace := range array(c.Get("traces")) {
			trace := object(rawTrace)
			p := NewParser(array(root.Get("snapshots")))
			steps := []any{}
			source := ""
			previous := 0
			cuts := append(append([]any{}, array(trace.Get("cuts"))...), float64(units(input)))
			for _, end := range cuts {
				at := int(end.(float64))
				result, e := p.Push(j.SliceUTF16(input, previous, at))
				if e != nil {
					t.Fatal(e)
				}
				source = jsConcat(source, text(result.Get("source")))
				steps = append(steps, j.New("events", result.Get("events"), "source", source))
				previous = at
			}
			result := p.Finish(normal)
			source = jsConcat(source, text(result.Get("source")))
			steps = append(steps, j.New("events", result.Get("events"), "source", source))
			p.Finish(normal)
			actual := j.New("steps", steps)
			hash := fmt.Sprintf("%x", sha256.Sum256(j.Encode(actual)))
			if hash != text(trace.Get("hash")) {
				t.Fatalf("%q normal=%v cuts=%s\ngot %s\nexpected hash %s", input, normal, j.Encode(trace.Get("cuts")), j.Encode(actual), trace.Get("hash"))
			}
			count++
		}
	}
	t.Logf("Matched %d captured streaming traces", count)
}

func BenchmarkParserBodyChunks(b *testing.B) {
	recipe, err := ValidateRecipe("note", j.New("description", "status", "has_content", true, "show_content", false, "tool_call", "target", "tool_call_args", j.New("text", "$content")))
	if err != nil {
		b.Fatal(err)
	}
	for _, size := range []int{65536, 262144} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			body := strings.Repeat("x", size)
			snapshots := []any{j.New("recipe", recipe, "revision", "fixture")}
			b.SetBytes(int64(size))
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				p := NewParser(snapshots)
				if _, err := p.Push("<note>"); err != nil {
					b.Fatal(err)
				}
				for at := 0; at < len(body); at += 64 {
					if _, err := p.Push(body[at:min(at+64, len(body))]); err != nil {
						b.Fatal(err)
					}
				}
				if _, err := p.Push("</note>"); err != nil {
					b.Fatal(err)
				}
				p.Finish(true)
			}
		})
	}
}

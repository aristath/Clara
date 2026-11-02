package chatcontext

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"testing"
)

func TestPredecessor(t *testing.T) {
	for _, filename := range []string{"predecessor.json", "predecessor-extra.json", "predecessor-results.json"} {
		t.Run(filename, func(t *testing.T) { checkPredecessor(t, filename) })
	}
}
func checkPredecessor(t *testing.T, filename string) {
	data, err := os.ReadFile("testdata/" + filename)
	if err != nil {
		t.Fatal(err)
	}
	v, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	root := object(v)
	v, err = j.DecodeSpecialNumbers(root, array(root.Get("numbers")))
	if err != nil {
		t.Fatal(err)
	}
	for i, v := range array(object(v).Get("cases")) {
		c := object(v)
		reply := Run(c)
		if c.Has("error") {
			if reply.Get("error") != c.Get("error") {
				t.Errorf("%d %s error: got %v want %v", i, text(c.Get("op")), reply.Get("error"), c.Get("error"))
			}
			continue
		}
		if reply.Has("error") {
			t.Errorf("%d %s: %v", i, text(c.Get("op")), reply.Get("error"))
			continue
		}
		actual := reply.Get("result")
		if c.Get("op") == "rolling" {
			r := object(actual).Copy()
			args := array(c.Get("args"))
			messages := array(args[0])
			options := object(args[1])
			indices := array(r.Get("indices"))
			refs := array(options.Get("references"))
			projected, source, references := []any{}, []any{}, []any{}
			for at, v := range array(r.Get("messages")) {
				index := int(number(indices[at]))
				if v == nil && index >= 0 {
					v = messages[index]
				}
				projected = append(projected, v)
				var ref any
				if index >= 0 && index < len(refs) {
					ref = refs[index]
				}
				references = append(references, ref)
			}
			for _, v := range array(r.Get("sourceIndices")) {
				source = append(source, messages[int(number(v))])
			}
			r.Set("messages", projected)
			r.Set("sourceMessages", source)
			r.Set("references", references)
			r.Del("indices")
			actual = r
		}

		safe, numbers := j.EncodeSpecialNumbers(New("value", actual))
		normalized, _ := j.Decode(j.Encode(New("safe", safe, "numbers", numbers)))
		n := object(normalized)
		restored, _ := j.DecodeSpecialNumbers(n.Get("safe"), array(n.Get("numbers")))
		actual = object(restored).Get("value")
		if !j.DeepEqual(actual, c.Get("value")) {
			t.Errorf("%d %s\n got %s\nwant %s", i, text(c.Get("op")), js(actual), js(c.Get("value")))
		}
	}
}

package conversations

import "testing"

func TestChangeRoundTrips(t *testing.T) {
	for _, pair := range [][2]string{
		{`{"a":1,"b":{"large":"same","x":2}}`, `{"a":2,"b":{"large":"same","x":3}}`},
		{`{"a":1,"b":2}`, `{"b":2,"a":1}`},
		{`[{"a":1},{"b":2}]`, `[{"a":3}]`},
		{`[1]`, `[1,2,{"new":true}]`},
		{`{"a":1,"b":null}`, `{"a":null,"c":false}`},
		{`{"nested":{}}`, `{"nested":{"__proto__":{"value":1},"constructor":{"prototype":2}}}`},
		{`{"b":1}`, `{"1":"new","b":1}`},
		{`{"1":"one","2":"old","z":1}`, `{"0":"new","1":"one","z":2}`},
		{`{}`, `{"b":null,"a":1}`},
	} {
		before, e := Decode([]byte(pair[0]))
		if e != nil {
			t.Fatal(e)
		}
		after, e := Decode([]byte(pair[1]))
		if e != nil {
			t.Fatal(e)
		}
		changes := Changes(before, after)
		applied, e := ApplyChanges(clone(before), changes)
		if e != nil {
			t.Fatal(e)
		}
		if string(Encode(applied)) != string(Encode(after)) {
			t.Fatalf("changed JSON layout: %s, want %s", Encode(applied), Encode(after))
		}
		if string(Encode(before)) != pair[0] {
			t.Fatal("changed source")
		}
	}
}

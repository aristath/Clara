package jsonvalue

import "testing"

func TestStringCoercion(t *testing.T) {
	for _, tc := range []struct{ json, want string }{
		{`null`, "null"},
		{`true`, "true"},
		{`false`, "false"},
		{`-0`, "0"},
		{`1.5`, "1.5"},
		{`1e-7`, "1e-7"},
		{`1e21`, "1e+21"},
		{`"βασιλικός 🌿"`, "βασιλικός 🌿"},
		{`"\ud800"`, string([]byte{0xed, 0xa0, 0x80})},
		{`{}`, "[object Object]"},
		{`{"name":"Demo"}`, "[object Object]"},
		{`[]`, ""},
		{`[null,"",1,true]`, ",,1,true"},
		{`["one",["two",null,{}],false]`, "one,two,,[object Object],false"},
	} {
		t.Run(tc.json, func(t *testing.T) {
			value, err := Decode([]byte(tc.json))
			if err != nil {
				t.Fatal(err)
			}
			if got := String(value); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestUTF8MatchesNodeStringEncoding(t *testing.T) {
	for _, tc := range []struct{ json, want string }{
		{`"\ud800"`, "�"},
		{`"\udfff"`, "�"},
		{`"\ud800\ud800\udfff\udfff"`, "�𐏿�"},
		{`"\ud83c\udf3f"`, "🌿"},
		{`"βασιλικός 🌿 e\u0301 \ufeff\u0000\r\n"`, "βασιλικός 🌿 é \ufeff\x00\r\n"},
	} {
		t.Run(tc.json, func(t *testing.T) {
			v, err := Decode([]byte(tc.json))
			if err != nil {
				t.Fatal(err)
			}
			if got := UTF8(v.(string)); got != tc.want {
				t.Fatalf("got %q (%x), want %q (%x)", got, got, tc.want, tc.want)
			}
		})
	}
}

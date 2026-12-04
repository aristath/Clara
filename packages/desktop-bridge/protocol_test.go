package main

import (
	"reflect"
	"testing"
)

func TestDesktopProtocolPreservesFragmentedUnicodeAndRejectsInvalidInstructions(t *testing.T) {
	var received [][]string
	parser := desktopParser{}
	wire := desktopInstruction("clipboard", "🍝 café,;", "") + desktopInstruction("sync", "123")
	for _, b := range []byte(wire) {
		if err := parser.push([]byte{b}, func(parts []string) error { received = append(received, append([]string{}, parts...)); return nil }); err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(received, [][]string{{"clipboard", "🍝 café,;", ""}, {"sync", "123"}}) {
		t.Fatal(received)
	}
	for _, wire := range []string{"x.key;", "1.a!", "99999999.a;", "1048577.a;"} {
		parser := desktopParser{}
		if err := parser.push([]byte(wire), func([]string) error { return nil }); err == nil {
			t.Fatal("Invalid instruction accepted", wire)
		}
	}
}

func TestDesktopProtocolNormalizesMalformedUTF8WithoutChangingInstructionLengths(t *testing.T) {
	for _, test := range []struct{ wire, value string }{{"4.name,2.\xff\xff;", "\ufffd\ufffd"}, {"4.name,2.\xe2\x82X;", "\ufffdX"}} {
		for _, fragmented := range []bool{false, true} {
			parser := desktopParser{}
			var received []string
			receive := func(parts []string) error { received = append([]string{}, parts...); return nil }
			if fragmented {
				for _, b := range []byte(test.wire) {
					if err := parser.push([]byte{b}, receive); err != nil {
						t.Fatal(err)
					}
				}
			} else if err := parser.push([]byte(test.wire), receive); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(received, []string{"name", test.value}) {
				t.Fatal(received, fragmented)
			}
		}
	}
}

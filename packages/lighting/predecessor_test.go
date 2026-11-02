package lighting

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"testing"
)

func fixture(t *testing.T) *j.Object {
	t.Helper()
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	v, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return object(v)
}
func evaluate(q *j.Object) (result any, message string) {
	defer func() {
		if value := recover(); value != nil {
			if e, ok := value.(inputError); ok {
				message = string(e)
			} else {
				panic(value)
			}
		}
	}()
	switch q.Get("op") {
	case "hex":
		result = hexColor(q.Get("value"))
	case "expand":
		result = frameValue(expandColors(q.Get("value")))
	case "duration":
		result = duration(q, "value")
	case "easing":
		result = easing(q, "value")
	case "parse":
		result = parseAnimation(q.Get("value")).value()
	case "controlled":
		a, c := controlledAnimation(q.Get("value"))
		result = j.New("animation", a.value(), "controls", c)
	case "interpolate":
		result = frameValue(interpolate(frameFrom(q.Get("from")), frameFrom(q.Get("to")), number(q.Get("fraction")), text(q.Get("curve"))))
	case "frame":
		result = animationFrame(parseAnimation(q.Get("animation")), frameFrom(q.Get("initial")), number(q.Get("elapsed"))).value()
	}
	return
}
func TestTypeScriptPredecessor(t *testing.T) {
	for i, value := range array(fixture(t).Get("cases")) {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			c := object(value)
			q := object(c.Get("request"))
			decoded, err := j.DecodeSpecialNumbers(q, array(q.Get("numbers")))
			if err != nil {
				t.Fatal(err)
			}
			result, message := evaluate(object(decoded))
			if message != text(c.Get("error")) {
				t.Fatalf("expected error %q, got %q", c.Get("error"), message)
			}
			if message != "" {
				return
			}
			expected := object(c.Get("result"))
			decoded, err = j.DecodeSpecialNumbers(expected, array(expected.Get("numbers")))
			if err != nil {
				t.Fatal(err)
			}
			if !j.DeepEqual(result, object(decoded).Get("value")) {
				t.Fatalf("expected %s\ngot %s", j.Encode(object(decoded).Get("value")), j.Encode(result))
			}
		})
	}
}

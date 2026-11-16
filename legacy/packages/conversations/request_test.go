package conversations

import "fmt"

// Round-trip native fixtures through JSON without shipping a second writer.
func requestTestReply(input []byte) (output []byte) {
	defer func() {
		if r := recover(); r != nil {
			output = Encode(New("error", fmt.Sprint(r)))
		}
	}()
	value, e := Decode(input)
	if e != nil {
		return Encode(New("error", e.Error()))
	}
	if obj(value) == nil {
		return Encode(New("error", "Expected conversation request"))
	}
	result, e := Run(obj(value))
	if e != nil {
		return Encode(New("error", e.Error()))
	}
	return Encode(New("value", result))
}

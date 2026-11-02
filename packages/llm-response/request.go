package response

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
)

func Handle(input []byte) (output []byte) {
	var id any
	encode := func(value any, err error) []byte {
		reply := New("result", value)
		if err != nil {
			reply.Set("error", err.Error())
		}
		safe, numbers := j.EncodeSpecialNumbers(reply)
		obj(safe).Set("numbers", numbers)
		return j.Encode(New("id", id, "reply", New("value", safe)))
	}
	defer func() {
		if failure := recover(); failure != nil {
			output = encode(nil, fmt.Errorf("%v", failure))
		}
	}()
	value, err := j.Decode(input)
	if err != nil {
		return encode(nil, err)
	}
	envelope := obj(value)
	id = envelope.Get("id")
	q := obj(envelope.Get("request"))
	restored, err := j.DecodeSpecialNumbers(q, arr(q.Get("numbers")))
	if err != nil {
		return encode(nil, err)
	}
	result, err := Run(obj(restored))
	return encode(result, err)
}

package response

import (
	j "github.com/aristath/go-storage/jsonvalue"
)

func wire(v any) any { result, _ := j.Decode(j.Encode(v)); return result }

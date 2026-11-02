package conversations

import (
	"crypto/sha256"
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

// MessageContextSource identifies context-bearing normalized content. Storage
// invalidation and model preparation must agree without depending on each other's worker.
func MessageContextSource(version any, message *Object) string {
	data := j.UTF8(string(Encode([]any{version, message.Get("role"), message.Get("content")})))
	return fmt.Sprintf("%x", sha256.Sum256([]byte(data)))
}

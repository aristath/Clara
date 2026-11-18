package store

import outbox "github.com/aristath/go-automation-events"

func newEvent(input Object, createdAt any) (Object, error) {
	return outbox.New(input, createdAt, boundedText)
}
func (s *store) outbox(op string, q Object) (any, error) {
	f := s.files
	return outbox.Run(op, q, outbox.Backend{
		Kind: "event", Now: f.now, Prepare: f.prepare, Has: f.has,
		Read:   func(path string) (Object, error) { return f.read(path, validateOutbox) },
		Write:  func(path string, r Object) (bool, error) { return f.write(path, r, validateOutbox) },
		Commit: func(r Object) error { return f.commit([]any{}, []any{}, []any{r}) },
		Visit:  f.outboxRecords, Remove: f.remove,
	}, newEvent)
}

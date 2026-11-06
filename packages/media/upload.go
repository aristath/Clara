package media

import (
	"encoding/binary"
	"io"
)

// NewUploadReader retains the existing framed upload contract. The publisher
// opens its destination before ready asks the sender for bytes.
func NewUploadReader(input io.Reader, ready func() error) io.Reader {
	return &uploadReader{reader: input, ready: ready}
}

// A zero-length frame commits an upload. EOF before that is an interrupted
// transfer, so the publisher removes partial bytes instead of cataloguing them.
type uploadReader struct {
	reader    io.Reader
	ready     func() error
	remaining uint32
	done      bool
}

func (r *uploadReader) Read(p []byte) (int, error) {
	if r.ready != nil {
		ready := r.ready
		r.ready = nil
		if err := ready(); err != nil {
			return 0, err
		}
	}
	if r.done {
		return 0, io.EOF
	}
	if r.remaining == 0 {
		if err := binary.Read(r.reader, binary.BigEndian, &r.remaining); err != nil {
			return 0, io.ErrUnexpectedEOF
		}
		if r.remaining == 0 {
			r.done = true
			return 0, io.EOF
		}
	}
	n, err := r.reader.Read(p[:min(len(p), int(r.remaining))])
	r.remaining -= uint32(n)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

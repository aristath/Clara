package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"encoding/binary"
	"encoding/json"
	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
)

func run(input io.Reader, output io.Writer, stream bool) error {
	reader := bufio.NewReader(input)
	engine := media.NewEngine()
	for {
		data, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err
		}
		if len(data) == 0 && err == io.EOF {
			return nil
		}
		var response []byte
		if stream {
			var q map[string]any
			if err := json.Unmarshal(data, &q); err != nil {
				response = media.Reply(nil, err)
			} else {
				opts, _ := q["options"].(map[string]any)
				now, _ := q["now"].(float64)
				dir, _ := q["directory"].(string)
				body := &uploadReader{reader: reader, ready: func() error {
					_, err := io.WriteString(output, "{\"ready\":true}\n")
					return err
				}}
				value, err := engine.Catalog(dir).Publish(body, media.Record(opts), now)
				response = media.Reply(value, err)
			}
		} else {
			response = engine.Request(data)
		}
		if _, e := output.Write(append(response, '\n')); e != nil {
			return e
		}
		if stream || err == io.EOF {
			return nil
		}
	}
}
func main() {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if process.Child() != nil {
			os.Exit(127)
		}
		return
	}
	if len(os.Args) == 4 && os.Args[1] == "--cleanup" {
		pid, _ := strconv.Atoi(os.Args[2])
		if process.Cleanup(pid, os.Args[3]) != nil {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 3 && os.Args[1] == "--cleanup-workspace" {
		if media.CleanupWorkspace(os.Args[2]) != nil {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "--process" {
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := runProcessing(ctx, os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	stream := len(os.Args) == 2 && os.Args[1] == "--stream"
	if err := run(os.Stdin, os.Stdout, stream); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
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

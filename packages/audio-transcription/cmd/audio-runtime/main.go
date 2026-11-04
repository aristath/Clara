package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"github.com/aristath/go-audio-transcription/host"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/sys/unix"
)

func run(ctx context.Context, input io.Reader, output io.Writer) error {
	server := host.NewServer(ctx)
	reader := bufio.NewReader(input)
	var pending sync.WaitGroup
	var replies sync.Mutex
	var writeErr, readErr error
	for {
		data, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			readErr = err
			break
		}
		if len(data) == 0 && err == io.EOF {
			break
		}
		job := server.Accept(data)
		pending.Add(1)
		go func() {
			defer pending.Done()
			reply := append(job(), '\n')
			replies.Lock()
			defer replies.Unlock()
			if writeErr != nil {
				return
			}
			_, writeErr = output.Write(reply)
			if writeErr != nil {
				if closer, ok := input.(io.Closer); ok {
					_ = closer.Close()
				}
			}
		}()
		if err == io.EOF {
			break
		}
	}
	// Closing the bridge cancels active audio before waiting for request replies.
	server.Close()
	pending.Wait()
	if writeErr != nil {
		return writeErr
	}
	return readErr
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	parent := os.Getppid()
	if err := unix.Prctl(unix.PR_SET_PDEATHSIG, uintptr(syscall.SIGTERM), 0, 0, 0); err != nil || parent == 1 || os.Getppid() != parent {
		fmt.Fprintln(os.Stderr, "Cannot protect native audio from losing its parent")
		os.Exit(1)
	}
	go func() { <-ctx.Done(); _ = os.Stdin.Close() }()
	var err error
	if len(os.Args) == 2 && (os.Args[1] == "--speech" || os.Args[1] == "--speech-media") {
		err = runSpeech(ctx, os.Stdin, os.Stdout, os.Args[1] == "--speech-media")
	} else {
		err = run(ctx, os.Stdin, os.Stdout)
	}
	if err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func runSpeech(ctx context.Context, input io.Reader, output io.Writer, media bool) error {
	data, err := io.ReadAll(input)
	if err != nil {
		return err
	}
	value, err := j.Decode(data)
	if err != nil {
		return err
	}
	q, _ := value.(*j.Object)
	r := host.New(ctx, host.RequestConfig(q))
	if media {
		return r.SpeechMedia(ctx, q.Get("input"), output)
	}
	encoder := json.NewEncoder(output)
	metadata, err := r.Speech(ctx, q.Get("input"), func(pcm []byte) error {
		return encoder.Encode(map[string]any{"type": "audio", "pcm": base64.StdEncoding.EncodeToString(pcm)})
	})
	if err != nil {
		return err
	}
	return encoder.Encode(map[string]any{"type": "done", "metadata": metadata})
}

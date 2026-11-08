// Disposable fixture executable; production imports the JavaScript engine directly.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	javascript "github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage"
)

func run(ctx context.Context) error {
	var request struct {
		Filename string
		CWD      string
		Env      map[string]string
	}
	if err := json.NewDecoder(os.Stdin).Decode(&request); err != nil {
		return err
	}
	base, err := storage.CanonicalPath(os.TempDir())
	if err != nil {
		return err
	}
	cwd, err := storage.CanonicalPath(request.CWD)
	if err != nil {
		return err
	}
	relative, err := filepath.Rel(base, cwd)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return fmt.Errorf("JavaScript fixture requires a disposable temporary working directory")
	}
	return javascript.Run(ctx, javascript.Options{
		Filename: request.Filename, CWD: cwd, Env: request.Env, Module: true,
		Output: func(stream, text string) {
			if stream == "stderr" {
				fmt.Fprint(os.Stderr, text)
			} else {
				fmt.Fprint(os.Stdout, text)
			}
		},
		Spawn: func(ctx context.Context, command process.Command) (process.Output, error) {
			controls := make(chan process.Control, 1)
			return process.Run(ctx, command, controls, func(event process.Event) bool {
				if event.Type == "started" {
					controls <- process.Control{Type: "admit"}
				}
				return true
			})
		},
	})
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--child" {
		if err := process.Child(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

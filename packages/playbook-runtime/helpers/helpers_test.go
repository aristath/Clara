package helpers_test

import (
	"context"

	"fmt"

	"os"

	"testing"

	"github.com/aristath/go-playbook-runtime/helpers"
	"github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if err := process.Child(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if handled, err := helpers.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if handled, err := javascript.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func spawn(ctx context.Context, command process.Command) (process.Output, error) {
	controls := make(chan process.Control, 1)
	return process.Run(ctx, command, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
}

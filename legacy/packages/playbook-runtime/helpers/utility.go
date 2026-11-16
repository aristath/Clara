package helpers

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	process "github.com/aristath/go-process-runtime"
)

// ProcessUtility is a mode of Core, entered before application startup. Physical
// descendants use the same shared process admission/cancellation as JS helpers.
func ProcessUtility() (bool, error) {
	if len(os.Args) < 2 || os.Args[1] != "--playbook-helper" {
		return false, nil
	}
	if len(os.Args) != 4 || !Known(os.Args[2]) {
		return true, errors.New("Native helper requires a known operation family and definition directory")
	}
	cwd, err := os.Getwd()
	if err != nil {
		return true, err
	}
	env := map[string]string{}
	for _, entry := range os.Environ() {
		key, value, ok := strings.Cut(entry, "=")
		if ok {
			env[key] = value
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	output, err := Run(ctx, os.Args[2], Options{DefinitionDir: os.Args[3], CWD: cwd, Env: env, Spawn: func(ctx context.Context, command process.Command) (process.Output, error) {
		controls := make(chan process.Control, 1)
		return process.Run(ctx, command, controls, func(event process.Event) bool {
			if event.Type == "started" {
				controls <- process.Control{Type: "admit"}
			}
			return true
		})
	}})
	if err == nil {
		_, err = fmt.Fprint(os.Stdout, output)
	}
	return true, err
}

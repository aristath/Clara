package core

import (
	"context"
	"fmt"
	"os"
	"strconv"

	media "github.com/aristath/go-media"
	"github.com/aristath/go-playbook-runtime/helpers"
	javascript "github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
)

// Native child/cleanup entry points run before the application acquires storage
// or opens listeners. Codecs use the existing process admission protocol.
func ProcessUtility() (bool, error) {
	if len(os.Args) >= 2 && os.Args[1] == "--run" {
		if len(os.Args) == 2 {
			return true, runApplication(false, false)
		}
		if len(os.Args) == 3 && os.Args[2] == "--watch" {
			return true, runApplication(true, false)
		}
		if len(os.Args) == 3 && os.Args[2] == "--dev" {
			return true, runApplication(true, true)
		}
		return true, fmt.Errorf("Usage: core --run [--watch|--dev]")
	}
	if len(os.Args) == 2 && os.Args[1] == "--terminal-worker" {
		return true, process.Serve(context.Background(), os.Stdin, os.Stdout)
	}
	if len(os.Args) == 2 && os.Args[1] == "--execution-provider" {
		return true, runExecutionProvider()
	}
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		return true, process.Child()
	}
	if len(os.Args) == 4 && (os.Args[1] == "--cleanup" || os.Args[1] == "--cleanup-descendants") {
		pid, err := strconv.Atoi(os.Args[2])
		if err != nil {
			return true, err
		}
		cleanup := process.Cleanup
		if os.Args[1] == "--cleanup-descendants" {
			cleanup = process.CleanupDescendants
		}
		return true, cleanup(pid, os.Args[3])
	}
	if len(os.Args) == 3 && os.Args[1] == "--cleanup-workspace" {
		return true, media.CleanupWorkspace(os.Args[2])
	}
	if handled, err := helpers.ProcessUtility(); handled {
		return true, err
	}
	return javascript.ProcessUtility()
}

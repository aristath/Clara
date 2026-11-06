package core

import (
	"os"
	"strconv"

	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
)

// Native child/cleanup entry points run before the application acquires storage
// or opens listeners. Codecs use the existing process admission protocol.
func ProcessUtility() (bool, error) {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		return true, process.Child()
	}
	if len(os.Args) == 4 && os.Args[1] == "--cleanup" {
		pid, err := strconv.Atoi(os.Args[2])
		if err != nil {
			return true, err
		}
		return true, process.Cleanup(pid, os.Args[3])
	}
	if len(os.Args) == 3 && os.Args[1] == "--cleanup-workspace" {
		return true, media.CleanupWorkspace(os.Args[2])
	}
	return false, nil
}

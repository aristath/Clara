package storage

import (
	"encoding/json"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"strconv"
	"strings"
	"syscall"
)

var ErrWriterUnavailable = errors.New("Writer ownership is ambiguous")
var ErrWriterLive = errors.New("Storage already has a live writer")

// WriterIdentity distinguishes a reused PID from the process that claimed a store.
func WriterIdentity(pid int) string {
	identity, _ := writerProcess(pid)
	return identity
}

// A zombie retains its PID/start time until its parent reaps it, but it can no
// longer write. kill(pid, 0) alone cannot distinguish it from a live owner.
func writerProcess(pid int) (identity string, exited bool) {
	data, err := ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err == nil {
		parts := strings.SplitN(string(data), ") ", 2)
		if len(parts) == 2 {
			fields := strings.Fields(parts[1])
			if len(fields) > 19 {
				return strconv.Itoa(pid) + ":" + fields[19], fields[0] == "Z"
			}
		}
	}
	return strconv.Itoa(pid), false
}

// ClaimWriter returns ownership separately from its final flush so the caller
// can retain a published claim and retry a transient directory-sync failure.
func ClaimWriter(path string, sync func(*os.File) error) (bool, error) {
	exists, err := Exists(path)
	if err != nil {
		return false, err
	}
	if exists {
		data, err := ReadRegularFile(path)
		if err != nil {
			return false, err
		}
		var owner struct {
			PID      float64 `json:"pid"`
			Identity string  `json:"identity"`
		}
		if err = j.Unmarshal(data, &owner); err != nil {
			return false, err
		}
		if !j.SafeInteger(owner.PID) || owner.PID < 1 || owner.Identity == "" {
			return false, ErrWriterUnavailable
		}
		pid := int(owner.PID)
		err = syscall.Kill(pid, 0)
		if err != nil && !errors.Is(err, syscall.ESRCH) {
			return false, err
		}
		if err == nil {
			identity, exited := writerProcess(pid)
			if !exited && identity == owner.Identity {
				return false, ErrWriterLive
			}
		}
		if err = Remove(path); err != nil {
			return false, err
		}
	}
	data, err := json.Marshal(struct {
		PID      int    `json:"pid"`
		Identity string `json:"identity"`
	}{os.Getpid(), WriterIdentity(os.Getpid())})
	if err != nil {
		return false, err
	}
	return AtomicWrite(path, data, Link, sync)
}

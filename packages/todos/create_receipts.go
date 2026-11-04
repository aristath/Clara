package todos

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	storage "github.com/aristath/go-storage"
	"os"
	"path/filepath"
)

func createReceiptPath(requestID string) string {
	sum := sha256.Sum256([]byte(requestID))
	return "creates/" + hex.EncodeToString(sum[:]) + ".json"
}
func validateCreateReceipt(receipt Object) error {
	if receipt == nil || text(receipt["requestId"]) == "" || len(text(receipt["inputHash"])) != 64 || !positive(receipt["todoId"]) {
		return errors.New("Invalid todo create receipt")
	}
	return nil
}
func createInputHash(input Object) string {
	sum := sha256.Sum256([]byte(jsonText(input)))
	return hex.EncodeToString(sum[:])
}

// The allocation state records that receipt storage has been established. A
// missing directory or guard after that point is unavailability, not an empty
// collection. Legacy stores are adopted once without scanning task bodies.
func (f *fileStore) ensureCreateReceipts() error {
	state, err := f.allocation()
	if err != nil {
		return err
	}
	guard := filepath.Join(f.root, "creates", "initialized")
	check := func() error {
		data, err := storage.ReadRegularFile(guard)
		if err != nil || string(data) != "initialized\n" {
			return errors.New("Todo create receipt storage is unavailable; restore the creates directory and its initialization guard, then retry")
		}
		return nil
	}
	if state["createReceiptsInitialized"] == true {
		return check()
	}
	if err := storage.MkdirAllDurable(filepath.Dir(guard), 0700, syncFile); err != nil {
		return err
	}
	exists, err := f.has("creates/initialized")
	if err != nil {
		return err
	}
	if exists {
		if err = check(); err != nil {
			return err
		}
		// A previous rename may have succeeded before its directory flush
		// failed. Confirm the entry before recording initialization as durable.
		if err = flushDirectory(filepath.Dir(guard)); err != nil {
			return err
		}
	} else {
		written, err := atomicWrite(guard, []byte("initialized\n"))
		if err != nil {
			return err
		}
		if !written {
			if err = flushDirectory(filepath.Dir(guard)); err != nil {
				return err
			}
		}
	}
	state["createReceiptsInitialized"] = true
	state["revision"] = number(state["revision"]) + 1
	written, err := f.write("state.json", state, validateState)
	if err != nil {
		return err
	}
	if !written {
		return flushDirectory(f.root)
	}
	return nil
}
func (f *fileStore) created(requestID, inputHash string) (Object, error) {
	if requestID == "" {
		return nil, nil
	}
	// Redo records remain authoritative before materialization has finished.
	if err := f.recover(); err != nil {
		return nil, err
	}
	var receipt Object
	for _, op := range f.pending {
		candidate := object(op["createReceipt"])
		if text(candidate["requestId"]) == requestID {
			receipt = candidate
			break
		}
	}
	if receipt == nil {
		if err := f.ensureCreateReceipts(); err != nil {
			return nil, err
		}
		var err error
		receipt, err = f.read(createReceiptPath(requestID), validateCreateReceipt)
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
	}
	if receipt["requestId"] != requestID || receipt["inputHash"] != inputHash {
		return nil, errors.New("Todo create requestId was already used for different input; check the saved todo before editing")
	}
	item, err := f.get(number(receipt["todoId"]))
	if err != nil {
		return nil, err
	}
	if item == nil {
		return nil, errors.New("This todo create already completed and the todo was deleted; discard the saved draft")
	}
	return item, nil
}
func (f *fileStore) publishCreateReceipt(receipt Object) error {
	if err := f.ensureCreateReceipts(); err != nil {
		return err
	}
	path := createReceiptPath(text(receipt["requestId"]))
	existing, err := f.read(path, validateCreateReceipt)
	if err == nil {
		if jsonText(existing) != jsonText(receipt) {
			return errors.New("Conflicting todo create receipt; files preserved")
		}
		// Retry its directory flush even when the previous rename already succeeded.
		return flushDirectory(filepath.Join(f.root, "creates"))
	}
	if !os.IsNotExist(err) {
		return err
	}
	written, err := f.write(path, receipt, validateCreateReceipt)
	if err != nil {
		return err
	}
	if !written {
		return errors.New("Todo create receipt needs its final directory flush; will retry")
	}
	return nil
}

func publicCreated(item Object) Object {
	if item == nil {
		return nil
	}
	return publicItem(item)
}

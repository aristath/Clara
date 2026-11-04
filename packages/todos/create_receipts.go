package todos

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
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

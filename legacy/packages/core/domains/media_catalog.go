package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
	"net/http"
	"path/filepath"
	"time"
)

func (h *Handler) videoRecipe() (*j.Object, error) {
	file, err := h.definitions.ReadDefinitionFile(filepath.Join(h.appRoot, "data/playbooks"), filepath.Join(h.root, "playbooks"), "generate-clara-video", "recipe.json")
	if err != nil {
		return nil, err
	}
	source := []byte(stringValue(file.Get("content")))
	value, err := j.Decode(source)
	if err != nil {
		return nil, err
	}
	recipe := objectValue(value)
	configuration := wireObject(media.VideoConfig())
	id := j.String(recipe.Get("default_model"))
	if !objectValue(configuration.Get("models")).Has(id) || !truthy(objectValue(recipe.Get("models")).Get(id)) {
		return nil, errors.New("Video recipe requires a supported default_model and its generation defaults")
	}
	return configuration.Merge(j.New("recipe", recipe, "recipeSha256", fmt.Sprintf("%x", sha256.Sum256(source)))), nil
}

func (h *Handler) imageCatalog(ctx context.Context) (*j.Object, error) {
	provider, err := h.imageProvider()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	returnValue, _, err := provider.json(ctx, http.MethodGet, "/api/capabilities", nil)
	return returnValue, err
}

package epicure

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixture(t *testing.T) Config {
	t.Helper()
	config, err := LoadConfig("../../data/cooking.json")
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	err = filepath.WalkDir(config.ModelsDir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(config.ModelsDir, path)
		if err != nil {
			return err
		}
		target := filepath.Join(root, relative)
		if entry.IsDir() {
			return os.MkdirAll(target, 0700)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, 0600)
	})
	if err != nil {
		t.Fatal(err)
	}
	config.ModelsDir = root
	return config
}
func rewrite(t *testing.T, config Config, perspective, name string, change func([]byte) []byte) {
	t.Helper()
	directory := config.ModelsDir
	if perspective != "metadata" {
		directory = filepath.Join(directory, perspective)
	}
	path := filepath.Join(directory, name)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	data = change(data)
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(config.ModelsDir, "manifest.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	var m manifest
	if err = json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(data)
	if perspective == "metadata" {
		m.Metadata.Files[name] = hex.EncodeToString(digest[:])
	} else {
		source := m.Models[perspective]
		source.Files[name] = hex.EncodeToString(digest[:])
		m.Models[perspective] = source
	}
	raw, err = json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(manifestPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
}
func TestRejectsBrokenArtifactsBeforeServingQueries(t *testing.T) {
	for _, kind := range []string{"checksum", "dimensions", "vocabulary", "dtype", "header", "bounds", "nonfinite", "byte_safeguard"} {
		t.Run(kind, func(t *testing.T) {
			config := fixture(t)
			switch kind {
			case "checksum":
				if err := os.WriteFile(filepath.Join(config.ModelsDir, "recipe_context", "config.json"), []byte("{}"), 0600); err != nil {
					t.Fatal(err)
				}
			case "dimensions":
				rewrite(t, config, "recipe_context", "config.json", func(data []byte) []byte {
					return []byte(strings.Replace(string(data), `"d_model": 300`, `"d_model": 299`, 1))
				})
			case "vocabulary":
				rewrite(t, config, "recipe_context", "vocab.json", func(data []byte) []byte {
					var v map[string]int
					_ = json.Unmarshal(data, &v)
					v["abalone"], v["abalone_mushroom"] = v["abalone_mushroom"], v["abalone"]
					result, _ := json.Marshal(v)
					return result
				})
			case "dtype":
				rewrite(t, config, "recipe_context", "embeddings.safetensors", func(data []byte) []byte { return []byte(strings.Replace(string(data), `"F32"`, `"F64"`, 1)) })
			case "header":
				rewrite(t, config, "recipe_context", "embeddings.safetensors", func(data []byte) []byte { binary.LittleEndian.PutUint64(data, uint64(len(data)+1)); return data })
			case "bounds":
				rewrite(t, config, "recipe_context", "embeddings.safetensors", func(data []byte) []byte { return []byte(strings.Replace(string(data), "2148000", "2148001", 1)) })
			case "nonfinite":
				rewrite(t, config, "recipe_context", "embeddings.safetensors", func(data []byte) []byte {
					offset := 8 + int(binary.LittleEndian.Uint64(data))
					binary.LittleEndian.PutUint32(data[offset:], math.Float32bits(float32(math.NaN())))
					return data
				})
			case "byte_safeguard":
				config.Limits.MaxModelBytes = 100
			}
			if _, err := Open(config); err == nil {
				t.Fatal("broken artifact accepted")
			}
		})
	}
}
func TestCSVAndDietaryMetadata(t *testing.T) {
	config := fixture(t)
	rewrite(t, config, "metadata", "ingredient_tags.csv", func(data []byte) []byte {
		return []byte(strings.TrimRight(strings.Replace(string(data), "Seafood,Seafood", `"Sea""food",Seafood`, 1), "\n"))
	})
	e, err := Open(config)
	if err != nil {
		t.Fatal(err)
	}
	match, err := e.Resolve(t.Context(), "abalone")
	if err != nil || match.Metadata.FoodGroup != `Sea"food` {
		t.Fatalf("CSV quoting lost: %+v %v", match, err)
	}
	// Dataset flags must survive unchanged, including both correct and
	// incorrect upstream tags. The package does not guess from food names.
	data, err := os.ReadFile(filepath.Join(config.ModelsDir, "ingredient_tags.csv"))
	if err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(bytes.NewReader(data)).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	columns := map[string]int{}
	for i, name := range rows[0] {
		columns[name] = i
	}
	for _, row := range rows[1:] {
		name := row[columns["name"]]
		if _, ok := e.index[name]; !ok {
			continue
		}
		match, err := e.Resolve(t.Context(), name)
		if err != nil || match.Metadata.IsVegan != (row[columns["is_vegan"]] == "True") || match.Metadata.IsVegetarian != (row[columns["is_vegetarian"]] == "True") {
			t.Fatalf("upstream tags altered for %s: %+v %v", name, match, err)
		}
	}
}
func TestConfigResolvesModelPathAndReadsEdits(t *testing.T) {
	config, err := LoadConfig("../../data/cooking.json")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "cooking.json")
	for _, root := range []string{"first", "second"} {
		config.ModelsDir = root
		data, _ := json.Marshal(config)
		if err = os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		loaded, err := LoadConfig(path)
		if err != nil || loaded.ModelsDir != filepath.Join(filepath.Dir(path), root) {
			t.Fatalf("config edit not read: %+v %v", loaded, err)
		}
	}
	config.Limits.MaxRequestBytes = 0
	data, _ := json.Marshal(config)
	_ = os.WriteFile(path, data, 0600)
	if _, err = LoadConfig(path); err == nil {
		t.Fatal("invalid safeguard accepted")
	}
}
func TestConcurrentQueriesDoNotExposeMutableModelData(t *testing.T) {
	e := testEngine(t)
	original, err := e.Resolve(t.Context(), "rice")
	if err != nil {
		t.Fatal(err)
	}
	if original.Metadata.NovaLevel != nil {
		*original.Metadata.NovaLevel = 999
	}
	fresh, _ := e.Resolve(t.Context(), "rice")
	if fresh.Metadata.NovaLevel != nil && *fresh.Metadata.NovaLevel == 999 {
		t.Fatal("query changed internal metadata")
	}
	for range 8 {
		t.Run("shared_engine", func(t *testing.T) {
			t.Parallel()
			if _, err := e.Query(t.Context(), Request{Operation: "ingredient_profile", Args: Arguments{Ingredient: "miso"}}); err != nil {
				t.Fatal(err)
			}
		})
	}
}

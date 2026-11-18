// Package epicure evaluates local culinary embeddings and ingredient metadata.
package epicure

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	storage "github.com/aristath/go-storage"
	"io"
	"math"
	"path/filepath"
	"strconv"
	"strings"
)

type Limits struct {
	MaxRequestBytes      int64 `json:"maxRequestBytes"`
	MaxResponseBytes     int64 `json:"maxResponseBytes"`
	MaxModelBytes        int64 `json:"maxModelBytes"`
	MaxPairPageBytes     int64 `json:"maxPairPageBytes"`
	MaxConcurrentQueries int   `json:"maxConcurrentQueries"`
}
type Config struct {
	ModelsDir    string `json:"modelsDir"`
	PairPageSize int    `json:"pairPageSize"`
	Limits       Limits `json:"limits"`
}

func LoadConfig(path string) (Config, error) {
	data, err := storage.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var config Config
	if err = json.Unmarshal(data, &config); err != nil {
		return config, err
	}
	if config.ModelsDir == "" || config.PairPageSize <= 0 || config.Limits.MaxRequestBytes <= 0 || config.Limits.MaxResponseBytes <= 0 || config.Limits.MaxModelBytes <= 0 || config.Limits.MaxPairPageBytes <= 0 || config.Limits.MaxConcurrentQueries <= 0 {
		return config, fmt.Errorf("cooking config requires modelsDir, a positive pairPageSize and positive safeguards")
	}
	if !filepath.IsAbs(config.ModelsDir) {
		config.ModelsDir = filepath.Join(filepath.Dir(path), config.ModelsDir)
	}
	config.ModelsDir, err = filepath.Abs(config.ModelsDir)
	return config, err
}

type artifact struct {
	Repository string            `json:"repository"`
	Revision   string            `json:"revision"`
	Files      map[string]string `json:"files"`
}
type manifest struct {
	Format         int                 `json:"format"`
	Dimensions     int                 `json:"dimensions"`
	VocabularySize int                 `json:"vocabularySize"`
	Models         map[string]artifact `json:"models"`
	Metadata       artifact            `json:"metadata"`
}
type Metadata struct {
	FoodGroup       string   `json:"foodGroup"`
	PrimaryCategory string   `json:"primaryCategory"`
	IsVegetarian    bool     `json:"isVegetarian"`
	IsVegan         bool     `json:"isVegan"`
	CuisineRegion   *string  `json:"cuisineRegion"`
	NovaLevel       *float64 `json:"novaLevel"`
}
type mode struct {
	ID       string    `json:"mode_id"`
	Kind     string    `json:"kind"`
	Property string    `json:"property"`
	Label    string    `json:"label"`
	Members  []string  `json:"members"`
	Pole     []float32 `json:"pole"`
}
type direction struct {
	name string
	pole []float32
}
type model struct {
	schema     string
	names      []string
	index      map[string]int
	embeddings []float32
	modes      []mode
	directions []direction
}

// Engine is immutable after Open and can be shared by concurrent callers.
type Engine struct {
	maxPairPageBytes int64
	pairPageSize     int
	manifest         manifest
	names            []string
	index            map[string]int
	metadata         map[string]Metadata
	models           map[string]*model
}

var perspectives = []string{"recipe_context", "balanced", "chemistry"}
var emptyMetadata = Metadata{FoodGroup: "Unknown", PrimaryCategory: "Unknown"}

// Open reads and verifies local artifacts once. It performs no network requests.
func Open(config Config) (*Engine, error) {
	if config.Limits.MaxModelBytes <= 0 || config.Limits.MaxPairPageBytes <= 0 || config.PairPageSize <= 0 {
		return nil, fmt.Errorf("maxModelBytes, maxPairPageBytes and pairPageSize must be positive")
	}
	e := &Engine{maxPairPageBytes: config.Limits.MaxPairPageBytes, pairPageSize: config.PairPageSize, models: map[string]*model{}, metadata: map[string]Metadata{}}
	data, err := readFile(filepath.Join(config.ModelsDir, "manifest.json"), config.Limits.MaxModelBytes)
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(data, &e.manifest); err != nil {
		return nil, err
	}
	if e.manifest.Format != 1 || e.manifest.Dimensions <= 0 || e.manifest.VocabularySize <= 0 {
		return nil, fmt.Errorf("invalid Epicure manifest")
	}
	meta, err := verifiedFiles(config.ModelsDir, e.manifest.Metadata, config.Limits.MaxModelBytes)
	if err != nil {
		return nil, err
	}
	if err = e.loadMetadata(meta["ingredient_tags.csv"]); err != nil {
		return nil, err
	}
	for _, perspective := range perspectives {
		source, ok := e.manifest.Models[perspective]
		if !ok {
			return nil, fmt.Errorf("missing %s model in manifest", perspective)
		}
		files, err := verifiedFiles(filepath.Join(config.ModelsDir, perspective), source, config.Limits.MaxModelBytes)
		if err != nil {
			return nil, err
		}
		m, err := e.loadModel(files)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", perspective, err)
		}
		e.models[perspective] = m
		if e.names == nil {
			e.names, e.index = m.names, m.index
		} else {
			for i, name := range e.names {
				if m.names[i] != name {
					return nil, fmt.Errorf("%s vocabulary differs from its siblings", perspective)
				}
			}
		}
		m.names, m.index = e.names, e.index
	}
	return e, nil
}
func readFile(path string, maxBytes int64) ([]byte, error) {
	file, err := storage.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, fmt.Errorf("model artifact exceeds configured byte safeguard: %s", path)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("model artifact exceeds configured byte safeguard: %s", path)
	}
	return data, nil
}
func verifiedFiles(root string, source artifact, maxBytes int64) (map[string][]byte, error) {
	if len(source.Files) == 0 {
		return nil, fmt.Errorf("artifact manifest has no files")
	}
	files := make(map[string][]byte, len(source.Files))
	for name, expected := range source.Files {
		if name == "" || filepath.IsAbs(name) || name == ".." || strings.HasPrefix(filepath.Clean(name), ".."+string(filepath.Separator)) {
			return nil, fmt.Errorf("invalid artifact path %q", name)
		}
		data, err := readFile(filepath.Join(root, name), maxBytes)
		if err != nil {
			return nil, err
		}
		digest := sha256.Sum256(data)
		if hex.EncodeToString(digest[:]) != expected {
			return nil, fmt.Errorf("Epicure artifact checksum mismatch: %s", name)
		}
		files[name] = data
	}
	return files, nil
}
func (e *Engine) loadModel(files map[string][]byte) (*model, error) {
	var config struct {
		Schema         string `json:"schema"`
		Dimensions     int    `json:"d_model"`
		VocabularySize int    `json:"vocab_size"`
	}
	if err := json.Unmarshal(files["config.json"], &config); err != nil {
		return nil, err
	}
	if config.Dimensions != e.manifest.Dimensions || config.VocabularySize != e.manifest.VocabularySize {
		return nil, fmt.Errorf("model dimensions do not match manifest")
	}
	var vocab map[string]int
	if err := json.Unmarshal(files["vocab.json"], &vocab); err != nil {
		return nil, err
	}
	if len(vocab) != config.VocabularySize {
		return nil, fmt.Errorf("vocabulary size does not match manifest")
	}
	m := &model{schema: config.Schema, names: make([]string, len(vocab)), index: vocab}
	for name, index := range vocab {
		if name == "" || index < 0 || index >= len(m.names) || m.names[index] != "" {
			return nil, fmt.Errorf("invalid vocabulary indices")
		}
		m.names[index] = name
	}
	embeddings, err := loadEmbeddings(files["embeddings.safetensors"], config.VocabularySize, config.Dimensions)
	if err != nil {
		return nil, err
	}
	m.embeddings = embeddings
	for i := range m.names {
		if err := normalize(m.embeddings[i*config.Dimensions : (i+1)*config.Dimensions]); err != nil {
			return nil, err
		}
	}
	if err = json.Unmarshal(files["modes.json"], &m.modes); err != nil {
		return nil, err
	}
	for i := range m.modes {
		if len(m.modes[i].Pole) != config.Dimensions {
			return nil, fmt.Errorf("invalid mode dimensions")
		}
		if err = normalize(m.modes[i].Pole); err != nil {
			return nil, err
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(files["supervised_poles.json"]))
	token, err := decoder.Token()
	if err != nil || token != json.Delim('{') {
		return nil, fmt.Errorf("invalid direction object")
	}
	for decoder.More() {
		name, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		var pole []float32
		if err = decoder.Decode(&pole); err != nil {
			return nil, err
		}
		if len(pole) != config.Dimensions {
			return nil, fmt.Errorf("invalid direction dimensions")
		}
		if err = normalize(pole); err != nil {
			return nil, err
		}
		m.directions = append(m.directions, direction{name.(string), pole})
	}
	if _, err = decoder.Token(); err != nil {
		return nil, err
	}
	return m, nil
}
func loadEmbeddings(data []byte, rows, dimensions int) ([]float32, error) {
	if len(data) < 9 {
		return nil, fmt.Errorf("invalid safetensors header")
	}
	headerSize := binary.LittleEndian.Uint64(data)
	if headerSize > uint64(len(data)-8) {
		return nil, fmt.Errorf("invalid safetensors header")
	}
	headerEnd := 8 + int(headerSize)
	var header struct {
		Embeddings struct {
			Dtype   string `json:"dtype"`
			Shape   []int  `json:"shape"`
			Offsets []int  `json:"data_offsets"`
		} `json:"embeddings"`
	}
	if err := json.Unmarshal(data[8:headerEnd], &header); err != nil {
		return nil, err
	}
	tensor := header.Embeddings
	if tensor.Dtype != "F32" || len(tensor.Shape) != 2 || tensor.Shape[0] != rows || tensor.Shape[1] != dimensions || len(tensor.Offsets) != 2 {
		return nil, fmt.Errorf("Unexpected Epicure embeddings tensor")
	}
	start, end := tensor.Offsets[0], tensor.Offsets[1]
	// Validate the byte span before using file dimensions in an allocation.
	if start < 0 || end < start || end > len(data)-headerEnd || rows > (end-start)/4/dimensions || rows*dimensions*4 != end-start {
		return nil, fmt.Errorf("Invalid Epicure tensor bounds")
	}
	values := make([]float32, rows*dimensions)
	for i := range values {
		values[i] = math.Float32frombits(binary.LittleEndian.Uint32(data[headerEnd+start+i*4:]))
		if math.IsNaN(float64(values[i])) || math.IsInf(float64(values[i]), 0) {
			return nil, fmt.Errorf("non-finite embedding")
		}
	}
	return values, nil
}

// Read the upstream tags as data; do not infer diets from ingredient names.
func (e *Engine) loadMetadata(data []byte) error {
	reader := csv.NewReader(bytes.NewReader(data))
	header, err := reader.Read()
	if err != nil {
		return err
	}
	columns := map[string]int{}
	for i, name := range header {
		columns[name] = i
	}
	for {
		row, err := reader.Read()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		field := func(name string) string {
			if i, ok := columns[name]; ok {
				return row[i]
			}
			return ""
		}
		name := field("name")
		if name == "" {
			continue
		}
		metadata := Metadata{FoodGroup: field("food_group"), PrimaryCategory: field("primary_category"), IsVegetarian: field("is_vegetarian") == "True", IsVegan: field("is_vegan") == "True"}
		if metadata.FoodGroup == "" {
			metadata.FoodGroup = "Unknown"
		}
		if metadata.PrimaryCategory == "" {
			metadata.PrimaryCategory = "Unknown"
		}
		if region := field("cuisine_region"); region != "" {
			metadata.CuisineRegion = &region
		}
		if raw := field("nova_level"); raw != "" {
			n, err := strconv.ParseFloat(raw, 64)
			if err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
				metadata.NovaLevel = &n
			}
		}
		e.metadata[name] = metadata
	}
}
func (e *Engine) metadataFor(name string) Metadata {
	if metadata, ok := e.metadata[name]; ok {
		if metadata.CuisineRegion != nil {
			region := *metadata.CuisineRegion
			metadata.CuisineRegion = &region
		}
		if metadata.NovaLevel != nil {
			level := *metadata.NovaLevel
			metadata.NovaLevel = &level
		}
		return metadata
	}
	return emptyMetadata
}

package epicure

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"

	"golang.org/x/text/unicode/norm"
)

type Object = map[string]any
type Target struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}
type Arguments struct {
	Query              string   `json:"query"`
	Ingredient         string   `json:"ingredient"`
	Ingredients        []string `json:"ingredients"`
	IngredientA        string   `json:"ingredient_a"`
	IngredientB        string   `json:"ingredient_b"`
	Perspective        string   `json:"perspective"`
	Limit              *int     `json:"limit"`
	PairOffset         int      `json:"pair_offset"`
	PairLimit          *int     `json:"pair_limit"`
	Diet               string   `json:"diet"`
	IncludeGroups      []string `json:"include_groups"`
	ExcludeGroups      []string `json:"exclude_groups"`
	ExcludeIngredients []string `json:"exclude_ingredients"`
	Candidates         []string `json:"candidates"`
	CandidateQuery     string   `json:"candidate_query"`
	Seed               string   `json:"seed"`
	Target             Target   `json:"target"`
	TargetA            Target   `json:"target_a"`
	TargetB            Target   `json:"target_b"`
	AngleDegrees       *float64 `json:"angle_degrees"`
	Kind               string   `json:"kind"`
}
type Request struct {
	Operation string    `json:"operation"`
	Args      Arguments `json:"args"`
}
type Match struct {
	Input    string   `json:"input,omitempty"`
	Name     string   `json:"name"`
	Method   string   `json:"method"`
	Metadata Metadata `json:"metadata"`
}
type Ranked struct {
	Ingredient string   `json:"ingredient"`
	Cosine     float64  `json:"cosine"`
	Rank       int      `json:"rank"`
	Percentile float64  `json:"percentile"`
	Metadata   Metadata `json:"metadata"`
}

// Query evaluates one cooking operation. Result counts are bounded by model data.
func (e *Engine) Query(ctx context.Context, request Request) (Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	a := request.Args
	limit := 10
	switch request.Operation {
	case "find_pairings", "pareto_navigate":
		limit = 12
	case "list_targets":
		limit = 20
	case "closest_modes":
		limit = 5
	}
	if a.Limit != nil {
		limit = *a.Limit
	}
	if limit < 1 {
		return nil, fmt.Errorf("limit must be a positive integer")
	}
	p := strings.ToLower(strings.TrimSpace(a.Perspective))
	if p == "" {
		if request.Operation == "find_pairings" {
			p = "all"
		} else {
			p = "balanced"
		}
	}
	if alias, ok := perspectiveAliases[p]; ok {
		p = alias
	}
	if _, ok := e.models[p]; !ok && (p != "all" || request.Operation != "find_pairings") {
		return nil, fmt.Errorf("perspective must be recipe_context, balanced, or chemistry")
	}
	for _, list := range [][]string{a.Ingredients, a.IncludeGroups, a.ExcludeGroups, a.ExcludeIngredients, a.Candidates} {
		for _, s := range list {
			if strings.TrimSpace(s) == "" {
				return nil, fmt.Errorf("ingredient and filter entries must not be blank")
			}
		}
	}
	var result Object
	var err error
	switch request.Operation {
	case "ingredient_search":
		if strings.TrimSpace(a.Query) == "" {
			return nil, fmt.Errorf("query is required")
		}
		rows, searchErr := e.Search(ctx, a.Query, limit)
		err = searchErr
		result = Object{"results": rows, "model": e.Info()}
	case "neighbors":
		result, err = e.neighbors(ctx, a.Ingredient, p, limit)
	case "ingredient_profile":
		result, err = e.profile(ctx, a.Ingredient)
	case "pairing_score":
		result, err = e.pairingScore(ctx, a.IngredientA, a.IngredientB)
	case "find_pairings":
		a.Diet = strings.ToLower(strings.TrimSpace(a.Diet))
		if a.Diet == "" {
			a.Diet = "any"
		}
		if a.Diet != "any" && a.Diet != "vegan" && a.Diet != "vegetarian" {
			return nil, fmt.Errorf("diet must be any, vegetarian, or vegan")
		}
		result, err = e.findPairings(ctx, a.Ingredients, p, limit, a)
	case "dish_analysis":
		result, err = e.analyzeDish(ctx, a, limit)
	case "compare_perspectives":
		result, err = e.comparePerspectives(ctx, a.Ingredient, limit)
	case "morph":
		angle := 25.0
		if a.AngleDegrees != nil {
			angle = *a.AngleDegrees
		}
		if math.IsNaN(angle) || math.IsInf(angle, 0) {
			return nil, fmt.Errorf("angle_degrees must be finite")
		}
		result, err = e.morph(ctx, a.Seed, p, a.Target, angle, limit)
	case "pareto_navigate":
		result, err = e.pareto(ctx, a.Seed, p, a.Target, limit)
	case "list_targets":
		if a.Kind != "mode" && a.Kind != "direction" {
			return nil, fmt.Errorf("kind must be direction or mode")
		}
		result, err = e.listTargets(ctx, p, a.Kind, a.Query, limit)
	case "closest_modes":
		a.Kind = strings.ToLower(strings.TrimSpace(a.Kind))
		if a.Kind != "" && a.Kind != "binary" && a.Kind != "continuous" && a.Kind != "factor" {
			return nil, fmt.Errorf("kind must be binary, continuous, or factor")
		}
		result, err = e.closestModes(ctx, a.Ingredient, p, a.Kind, limit)
	case "cultural_profile":
		ingredient, resolveErr := e.Resolve(ctx, a.Ingredient)
		if resolveErr != nil {
			return nil, resolveErr
		}
		byModel := Object{}
		for _, p := range perspectives {
			scores, scoreErr := e.cuisineScores(ctx, ingredient.Name, p)
			if scoreErr != nil {
				return nil, scoreErr
			}
			byModel[p] = scores
		}
		result = Object{"ingredient": ingredient.Name, "perspectives": byModel}
	case "compare_targets":
		av, ap, resolveErr := e.target(ctx, e.models[p], a.TargetA)
		if resolveErr != nil {
			return nil, resolveErr
		}
		bv, bp, resolveErr := e.target(ctx, e.models[p], a.TargetB)
		if resolveErr != nil {
			return nil, resolveErr
		}
		result = Object{"perspective": p, "targetA": ap, "targetB": bp, "cosine": round(dot(av, bv), 6)}
	default:
		return nil, fmt.Errorf("unknown cooking operation %q", request.Operation)
	}
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	return result, nil
}
func (e *Engine) Info() Object {
	models := Object{}
	for _, p := range perspectives {
		m := e.models[p]
		models[p] = Object{"schema": m.schema, "modes": len(m.modes), "directions": len(m.directions), "repository": e.manifest.Models[p].Repository, "revision": e.manifest.Models[p].Revision}
	}
	return Object{"local": true, "vocabularySize": len(e.names), "dimensions": e.manifest.Dimensions, "perspectives": models}
}

func (e *Engine) rank(ctx context.Context, m *model, query []float32, filters Arguments, excluded map[string]bool, limit int) ([]Ranked, error) {
	include, exclude := normalizedSet(filters.IncludeGroups), normalizedSet(filters.ExcludeGroups)
	candidateQuery := normalizeName(filters.CandidateQuery)
	rows := []Ranked{}
	for i, name := range m.names {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if excluded[name] {
			continue
		}
		metadata := e.metadata[name]
		if filters.Diet == "vegetarian" && !metadata.IsVegetarian || filters.Diet == "vegan" && !metadata.IsVegan {
			continue
		}
		if candidateQuery != "" && !strings.Contains(normalizeName(name+" "+metadata.FoodGroup+" "+metadata.PrimaryCategory), candidateQuery) {
			continue
		}
		group := normalizeName(metadata.FoodGroup)
		if len(include) > 0 && !include[group] || exclude[group] {
			continue
		}
		rows = append(rows, Ranked{Ingredient: name, Cosine: dot(query, e.row(m, i))})
	}
	slices.SortFunc(rows, func(a, b Ranked) int {
		if n := compareDesc(a.Cosine, b.Cosine); n != 0 {
			return n
		}
		return compareNames(a.Ingredient, b.Ingredient)
	})
	total := len(rows)
	denominator := max(1, total-1)
	rows = take(rows, limit)
	for i := range rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		rows[i].Cosine = round(rows[i].Cosine, 6)
		rows[i].Rank = i + 1
		rows[i].Percentile = round(100*float64(total-i-1)/float64(denominator), 2)
		rows[i].Metadata = e.metadataFor(rows[i].Ingredient)
	}
	return rows, nil
}
func (e *Engine) neighbors(ctx context.Context, input, p string, limit int) (Object, error) {
	ingredient, err := e.Resolve(ctx, input)
	if err != nil {
		return nil, err
	}
	results, err := e.neighborRows(ctx, ingredient.Name, p, limit)
	if err != nil {
		return nil, err
	}
	return Object{"ingredient": ingredient.Name, "matchedBy": ingredient.Method, "perspective": p, "results": results}, nil
}
func (e *Engine) neighborRows(ctx context.Context, name, p string, limit int) ([]Ranked, error) {
	m := e.models[p]
	return e.rank(ctx, m, e.row(m, e.index[name]), Arguments{}, map[string]bool{name: true}, limit)
}
func (e *Engine) ingredients(ctx context.Context, inputs []string) ([]string, error) {
	names := []string{}
	seen := map[string]bool{}
	for _, input := range inputs {
		match, err := e.Resolve(ctx, input)
		if err != nil {
			return nil, err
		}
		if !seen[match.Name] {
			seen[match.Name] = true
			names = append(names, match.Name)
		}
	}
	return names, nil
}
func (e *Engine) findPairings(ctx context.Context, inputs []string, p string, limit int, filters Arguments) (Object, error) {
	names, err := e.ingredients(ctx, inputs)
	if err != nil {
		return nil, err
	}
	if len(names) == 0 {
		return nil, fmt.Errorf("At least one ingredient is required")
	}
	excluded := map[string]bool{}
	for _, name := range names {
		excluded[name] = true
	}
	for _, input := range filters.ExcludeIngredients {
		match, err := e.Resolve(ctx, input)
		if err != nil {
			return nil, err
		}
		excluded[match.Name] = true
	}
	if len(filters.Candidates) > 0 {
		candidates, err := e.ingredients(ctx, filters.Candidates)
		if err != nil {
			return nil, err
		}
		allowed := map[string]bool{}
		for _, name := range candidates {
			allowed[name] = true
		}
		for _, name := range e.names {
			if !allowed[name] {
				excluded[name] = true
			}
		}
	}
	selected := []string{p}
	if p == "all" {
		selected = perspectives
	}
	byModel := Object{}
	for _, p := range selected {
		m := e.models[p]
		vectors := make([][]float32, len(names))
		for i, name := range names {
			vectors[i] = e.row(m, m.index[name])
		}
		query, err := centroid(ctx, vectors)
		if err != nil {
			return nil, err
		}
		rows, err := e.rank(ctx, m, query, filters, excluded, limit)
		if err != nil {
			return nil, err
		}
		byModel[p] = rows
	}
	return Object{"ingredients": names, "perspective": p, "perspectives": byModel, "evidence": "Learned cosine similarities within each model. Recipe frequencies and taste probabilities are not measured or returned."}, nil
}
func (e *Engine) pairingScore(ctx context.Context, aInput, bInput string) (Object, error) {
	a, err := e.Resolve(ctx, aInput)
	if err != nil {
		return nil, err
	}
	b, err := e.Resolve(ctx, bInput)
	if err != nil {
		return nil, err
	}
	if a.Name == b.Name {
		return nil, fmt.Errorf("Pairing ingredients must be different")
	}
	byModel := Object{}
	for _, p := range perspectives {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		m := e.models[p]
		ai, bi := m.index[a.Name], m.index[b.Name]
		av, bv := e.row(m, ai), e.row(m, bi)
		score := dot(av, bv)
		rankA, rankB, belowA, belowB := 1, 1, 0, 0
		for i := range m.names {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			row := e.row(m, i)
			if i != ai {
				if dot(av, row) > score {
					rankA++
				} else {
					belowA++
				}
			}
			if i != bi {
				if dot(bv, row) > score {
					rankB++
				} else {
					belowB++
				}
			}
		}
		denominator := float64(len(m.names) - 1)
		byModel[p] = Object{"cosine": round(score, 6), "rankFromA": rankA, "rankFromB": rankB, "percentileFromA": round(100*float64(belowA)/denominator, 2), "percentileFromB": round(100*float64(belowB)/denominator, 2)}
	}
	return Object{"ingredients": []string{a.Name, b.Name}, "perspectives": byModel}, nil
}

type dishPair struct {
	Ingredients  [2]string  `json:"ingredients"`
	Perspectives pairScores `json:"perspectives"`
}

type pairScores struct {
	RecipeContext float64 `json:"recipe_context"`
	Balanced      float64 `json:"balanced"`
	Chemistry     float64 `json:"chemistry"`
}

// Pair order follows the resolved ingredient order, so offsets remain stable when
// callers repeat the same dish. Only the requested page and summary extrema live
// in memory; all pairs contribute to the summary.
func (e *Engine) analyzeDish(ctx context.Context, args Arguments, bridgeLimit int) (Object, error) {
	pageLimit := e.pairPageSize
	if args.PairLimit != nil {
		pageLimit = *args.PairLimit
	}
	if args.PairOffset < 0 || pageLimit < 1 {
		return nil, fmt.Errorf("pair_offset must be non-negative and pair_limit must be positive")
	}
	names, err := e.ingredients(ctx, args.Ingredients)
	if err != nil {
		return nil, err
	}
	if len(names) < 2 {
		return nil, fmt.Errorf("Dish analysis requires at least two different ingredients")
	}
	total := len(names) * (len(names) - 1) / 2
	offset := min(args.PairOffset, total)
	pairs := []dishPair{}
	var sums [3]float64
	var weakest, strongest [3]dishPair
	var low, high [3]float64
	pageBytes := int64(2) // JSON array brackets.
	pageFull := false
	index := 0
	for i, a := range names {
		for _, b := range names[i+1:] {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			var scores [3]float64
			for k, p := range perspectives {
				m := e.models[p]
				scores[k] = round(dot(e.row(m, m.index[a]), e.row(m, m.index[b])), 6)
			}
			pair := dishPair{[2]string{a, b}, pairScores{scores[0], scores[1], scores[2]}}
			for k, score := range scores {
				sums[k] += score
				if index == 0 || score < low[k] {
					low[k], weakest[k] = score, pair
				}
				if index == 0 || score >= high[k] {
					high[k], strongest[k] = score, pair
				}
			}
			if index >= offset && !pageFull && len(pairs) < pageLimit {
				candidate := pair
				encoded, err := json.Marshal(candidate)
				if err != nil {
					return nil, err
				}
				size := int64(len(encoded))
				if len(pairs) > 0 {
					size++
				} // Comma between pairs.
				if pageBytes+size > e.maxPairPageBytes {
					if len(pairs) == 0 {
						return nil, fmt.Errorf("one dish pair exceeds maxPairPageBytes")
					}
					pageFull = true
				} else {
					pairs = append(pairs, candidate)
					pageBytes += size
				}
			}
			index++
		}
	}
	byModel := Object{}
	for k, p := range perspectives {
		byModel[p] = Object{"meanPairCosine": round(sums[k]/float64(total), 6), "leastSimilarPair": weakest[k], "mostSimilarPair": strongest[k]}
	}
	suggestions, err := e.findPairings(ctx, names, "all", bridgeLimit, Arguments{})
	if err != nil {
		return nil, err
	}
	var nextOffset any
	if offset+len(pairs) < total {
		nextOffset = offset + len(pairs)
	}
	return Object{"ingredients": names, "pairs": pairs,
		"pairsPage":    Object{"offset": offset, "limit": pageLimit, "total": total, "nextOffset": nextOffset},
		"perspectives": byModel, "pairingSuggestions": suggestions["perspectives"]}, nil
}
func (e *Engine) profile(ctx context.Context, input string) (Object, error) {
	match, err := e.Resolve(ctx, input)
	if err != nil {
		return nil, err
	}
	byModel := Object{}
	for _, p := range perspectives {
		neighbors, err := e.neighborRows(ctx, match.Name, p, 5)
		if err != nil {
			return nil, err
		}
		modes, err := e.modeRows(ctx, match.Name, p, "", 3)
		if err != nil {
			return nil, err
		}
		cuisines, err := e.cuisineScores(ctx, match.Name, p)
		if err != nil {
			return nil, err
		}
		byModel[p] = Object{"neighbors": neighbors, "closestModes": modes, "cuisines": take(cuisines, 5)}
	}
	return Object{"ingredient": match.Name, "metadata": e.metadataFor(match.Name), "perspectives": byModel}, nil
}
func (e *Engine) comparePerspectives(ctx context.Context, input string, limit int) (Object, error) {
	match, err := e.Resolve(ctx, input)
	if err != nil {
		return nil, err
	}
	rankings := map[string][]Ranked{}
	byModel := Object{}
	evidence := map[string][]string{}
	for _, p := range perspectives {
		rows, err := e.neighborRows(ctx, match.Name, p, limit)
		if err != nil {
			return nil, err
		}
		rankings[p] = rows
		byModel[p] = rows
		for _, row := range rows {
			evidence[row.Ingredient] = append(evidence[row.Ingredient], p)
		}
	}
	shared := []Object{}
	distinctive := Object{}
	for name, models := range evidence {
		if len(models) > 1 {
			shared = append(shared, Object{"ingredient": name, "perspectives": models})
		}
	}
	slices.SortFunc(shared, func(a, b Object) int {
		if n := len(b["perspectives"].([]string)) - len(a["perspectives"].([]string)); n != 0 {
			return n
		}
		return compareNames(a["ingredient"].(string), b["ingredient"].(string))
	})
	for _, p := range perspectives {
		unique := []Ranked{}
		for _, row := range rankings[p] {
			if len(evidence[row.Ingredient]) == 1 {
				unique = append(unique, row)
			}
		}
		distinctive[p] = unique
	}
	return Object{"ingredient": match.Name, "perspectives": byModel, "shared": shared, "distinctive": distinctive}, nil
}
func (e *Engine) target(ctx context.Context, m *model, input Target) ([]float32, Object, error) {
	query := normalizeName(input.Name)
	switch input.Kind {
	case "ingredient":
		match, err := e.Resolve(ctx, input.Name)
		if err != nil {
			return nil, nil, err
		}
		return e.row(m, m.index[match.Name]), Object{"kind": "ingredient", "id": match.Name, "label": humanize(match.Name)}, nil
	case "direction":
		for _, d := range m.directions {
			if err := ctx.Err(); err != nil {
				return nil, nil, err
			}
			if d.name == input.Name || normalizeName(d.name) == query {
				return d.pole, Object{"kind": "direction", "id": d.name, "label": humanize(d.name)}, nil
			}
		}
	case "mode":
		for _, mode := range m.modes {
			if err := ctx.Err(); err != nil {
				return nil, nil, err
			}
			if mode.ID == input.Name || normalizeName(mode.Label) == query {
				return mode.Pole, Object{"kind": "mode", "id": mode.ID, "label": mode.Label, "modeKind": mode.Kind}, nil
			}
		}
	default:
		return nil, nil, fmt.Errorf("target kind must be ingredient, direction, or mode")
	}
	return nil, nil, fmt.Errorf("Unknown %s %q", input.Kind, input.Name)
}
func (e *Engine) morph(ctx context.Context, seedInput, p string, input Target, angle float64, limit int) (Object, error) {
	seed, err := e.Resolve(ctx, seedInput)
	if err != nil {
		return nil, err
	}
	m := e.models[p]
	vector := e.row(m, m.index[seed.Name])
	target, public, err := e.target(ctx, m, input)
	if err != nil {
		return nil, err
	}
	projection := dot(vector, target)
	perpendicular := make([]float32, len(vector))
	norm := 0.0
	for i := range vector {
		perpendicular[i] = float32(float64(target[i]) - projection*float64(vector[i]))
		norm += float64(perpendicular[i]) * float64(perpendicular[i])
	}
	result := Object{"seed": seed.Name, "perspective": p, "target": public, "angleDegrees": angle}
	if norm < 1e-12 {
		neighbors, err := e.neighbors(ctx, seed.Name, p, limit)
		if err != nil {
			return nil, err
		}
		result["results"] = neighbors["results"]
		return result, nil
	}
	norm = math.Sqrt(norm)
	theta := math.Mod(angle, 360) * math.Pi / 180
	query := make([]float32, len(vector))
	for i := range vector {
		query[i] = float32(math.Cos(theta)*float64(vector[i]) + math.Sin(theta)*(float64(perpendicular[i])/norm))
	}
	if err = normalize(query); err != nil {
		return nil, err
	}
	rows, err := e.rank(ctx, m, query, Arguments{}, map[string]bool{seed.Name: true}, limit)
	if err != nil {
		return nil, err
	}
	result["results"] = take(rows, limit)
	return result, nil
}
func (e *Engine) pareto(ctx context.Context, seedInput, p string, input Target, limit int) (Object, error) {
	seed, err := e.Resolve(ctx, seedInput)
	if err != nil {
		return nil, err
	}
	m := e.models[p]
	vector := e.row(m, m.index[seed.Name])
	target, public, err := e.target(ctx, m, input)
	if err != nil {
		return nil, err
	}
	type candidate struct {
		Ingredient string   `json:"ingredient"`
		Similarity float64  `json:"seedSimilarity"`
		Alignment  float64  `json:"targetAlignment"`
		Metadata   Metadata `json:"metadata"`
	}
	candidates := []candidate{}
	for i, name := range m.names {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if name == seed.Name {
			continue
		}
		row := e.row(m, i)
		candidates = append(candidates, candidate{name, dot(row, vector), dot(row, target), e.metadataFor(name)})
	}
	slices.SortStableFunc(candidates, func(a, b candidate) int {
		if n := compareDesc(a.Similarity, b.Similarity); n != 0 {
			return n
		}
		return compareDesc(a.Alignment, b.Alignment)
	})
	frontier := []candidate{}
	best := math.Inf(-1)
	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if candidate.Alignment > best {
			frontier = append(frontier, candidate)
			best = candidate.Alignment
		}
	}
	sampled := frontier
	if len(frontier) > limit {
		sampled = make([]candidate, limit)
		for i := range sampled {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			index := 0
			if limit > 1 {
				index = int(math.Floor(float64(i*(len(frontier)-1))/float64(limit-1) + .5))
			}
			sampled[i] = frontier[index]
		}
	}
	for i := range sampled {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		sampled[i].Similarity = round(sampled[i].Similarity, 6)
		sampled[i].Alignment = round(sampled[i].Alignment, 6)
	}
	return Object{"seed": seed.Name, "perspective": p, "target": public, "frontier": sampled}, nil
}
func (e *Engine) listTargets(ctx context.Context, p, kind, queryInput string, limit int) (Object, error) {
	m := e.models[p]
	query := normalizeName(queryInput)
	targets := []Object{}
	if kind == "direction" {
		for _, d := range m.directions {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			targets = append(targets, Object{"id": d.name, "kind": "direction", "label": humanize(d.name)})
		}
	} else {
		for _, mode := range m.modes {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			targets = append(targets, Object{"id": mode.ID, "kind": "mode", "label": mode.Label, "modeKind": mode.Kind, "property": mode.Property, "members": append([]string{}, mode.Members...)})
		}
	}
	if query != "" {
		filtered := []Object{}
		for _, target := range targets {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if strings.Contains(normalizeName(target["id"].(string)+" "+target["label"].(string)), query) {
				filtered = append(filtered, target)
			}
		}
		targets = filtered
		slices.SortFunc(targets, func(a, b Object) int { return compareNames(a["id"].(string), b["id"].(string)) })
	}

	return Object{"perspective": p, "kind": kind, "total": len(targets), "targets": take(targets, limit)}, nil
}
func (e *Engine) closestModes(ctx context.Context, input, p, kind string, limit int) (Object, error) {
	match, err := e.Resolve(ctx, input)
	if err != nil {
		return nil, err
	}
	rows, err := e.modeRows(ctx, match.Name, p, kind, limit)
	if err != nil {
		return nil, err
	}
	return Object{"ingredient": match.Name, "perspective": p, "results": rows}, nil
}
func (e *Engine) modeRows(ctx context.Context, name, p, kind string, limit int) ([]Object, error) {
	m := e.models[p]
	vector := e.row(m, e.index[name])
	results := []Object{}
	for _, mode := range m.modes {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if kind != "" && mode.Kind != kind {
			continue
		}
		results = append(results, Object{"id": mode.ID, "kind": mode.Kind, "property": mode.Property, "label": mode.Label, "score": round(dot(vector, mode.Pole), 6), "members": append([]string{}, mode.Members...)})
	}
	slices.SortStableFunc(results, func(a, b Object) int { return compareDesc(a["score"].(float64), b["score"].(float64)) })
	return take(results, limit), nil
}
func (e *Engine) cuisineScores(ctx context.Context, name, p string) ([]Object, error) {
	m := e.models[p]
	vector := e.row(m, m.index[name])
	results := []Object{}
	for _, d := range m.directions {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !strings.HasPrefix(d.name, "cuisine:") {
			continue
		}
		score := dot(vector, d.pole)
		below := 0
		for i := range m.names {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if dot(e.row(m, i), d.pole) <= score {
				below++
			}
		}
		results = append(results, Object{"direction": d.name, "score": round(score, 6), "percentile": round(100*float64(below)/float64(len(m.names)), 2)})
	}
	slices.SortStableFunc(results, func(a, b Object) int { return compareDesc(a["score"].(float64), b["score"].(float64)) })
	return results, nil
}
func (e *Engine) row(m *model, index int) []float32 {
	n := e.manifest.Dimensions
	return m.embeddings[index*n : (index+1)*n]
}
func dot(a, b []float32) float64 {
	sum := 0.0
	for i, v := range a {
		sum += float64(v) * float64(b[i])
	}
	return sum
}
func normalize(vector []float32) error {
	norm := math.Sqrt(dot(vector, vector))
	if norm == 0 || math.IsNaN(norm) || math.IsInf(norm, 0) {
		return fmt.Errorf("Cannot normalize a zero-length or non-finite culinary vector")
	}
	for i, v := range vector {
		vector[i] = float32(float64(v) / norm)
	}
	return nil
}
func centroid(ctx context.Context, vectors [][]float32) ([]float32, error) {
	result := make([]float32, len(vectors[0]))
	for _, v := range vectors {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		for i, x := range v {
			result[i] += x
		}
	}
	for i, v := range result {
		result[i] = float32(float64(v) / float64(len(vectors)))
	}
	return result, normalize(result)
}
func round(value float64, digits int) float64 {
	scale := math.Pow10(digits)
	return math.Round(value*scale) / scale
}
func compareDesc(a, b float64) int {
	if a > b {
		return -1
	}
	if a < b {
		return 1
	}
	return 0
}
func take[T any](values []T, limit int) []T { return values[:min(max(limit, 0), len(values))] }
func normalizedSet(values []string) map[string]bool {
	set := map[string]bool{}
	for _, v := range values {
		set[normalizeName(v)] = true
	}
	return set
}

var namePattern = regexp.MustCompile(`[^a-z0-9]+`)
var accents = regexp.MustCompile("[\\x{0300}-\\x{036f}]")

func normalizeName(value string) string {
	value = accents.ReplaceAllString(norm.NFKD.String(value), "")
	value = strings.ToLower(value)
	value = strings.ReplaceAll(value, "&", " and ")
	return strings.Trim(namePattern.ReplaceAllString(value, "_"), "_")
}

var humanSeparators = regexp.MustCompile(`[_/:]+`)
var wordStart = regexp.MustCompile(`\b\w`)

func humanize(value string) string {
	return wordStart.ReplaceAllStringFunc(humanSeparators.ReplaceAllString(value, " "), strings.ToUpper)
}
func compareNames(a, b string) int {
	if n := strings.Compare(strings.ToLower(a), strings.ToLower(b)); n != 0 {
		return n
	}
	return -strings.Compare(a, b)
}

var perspectiveAliases = map[string]string{
	"cooc":      "recipe_context",
	"practical": "recipe_context",
	"core":      "balanced",
	"chem":      "chemistry",
}

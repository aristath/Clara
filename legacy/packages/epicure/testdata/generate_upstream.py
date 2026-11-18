"""Regenerate calculation references using the authors' pinned epicure.py.

Development only: pip install numpy safetensors. No Python is used at runtime.
Run from the repository root: python packages/epicure/testdata/generate_upstream.py
"""

import hashlib
import importlib.util
import json
import sys
import tempfile
from pathlib import Path
from urllib.request import urlopen

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
MODELS = ROOT / "data/models/epicure"
manifest = json.loads((MODELS / "manifest.json").read_text())
source = manifest["models"]["recipe_context"]
url = f"https://huggingface.co/{source['repository']}/resolve/{source['revision']}/epicure.py"
loader = urlopen(url).read()
with tempfile.TemporaryDirectory(prefix="epicure-reference-") as directory:
    path = Path(directory) / "epicure.py"
    path.write_bytes(loader)
    spec = importlib.util.spec_from_file_location("epicure_reference", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)

models = {name: module.Epicure.from_pretrained(str(MODELS / name)) for name in manifest["models"]}
cases = []


def add(operation, args, result):
    cases.append({"request": {"operation": operation, "args": args}, "result": result})


def rows(values):
    return [{"ingredient": name, "cosine": float(score)} for name, score in values]


def basket(model, ingredients, candidates=None, query="", limit=8):
    # The seed centroid used by the upstream MCP pairing graph's primary stage.
    vector = model.E[[model.vocab[name] for name in ingredients]].mean(axis=0)
    vector /= np.linalg.norm(vector)
    scores = model.E @ vector
    eligible = set(candidates if candidates is not None else model.vocab) - set(ingredients)
    if query:
        eligible = {name for name in eligible if query in name}
    ordered = sorted(eligible, key=lambda name: (-float(scores[model.vocab[name]]), name))[:limit]
    return [{"ingredient": name, "cosine": float(scores[model.vocab[name]])} for name in ordered]


for perspective, model in models.items():
    for ingredient in ["chicken", "miso", "tomato"]:
        add(
            "neighbors",
            {"ingredient": ingredient, "perspective": perspective, "limit": 5},
            {"results": rows(model.neighbors(ingredient, k=5))},
        )
    for seed, direction in [("rice", "cuisine:South_Asian"), ("corn", "cuisine:Latin_American")]:
        add(
            "morph",
            {
                "seed": seed,
                "perspective": perspective,
                "target": {"kind": "direction", "name": direction},
                "angle_degrees": 30,
                "limit": 5,
            },
            {"results": rows(model.slerp(seed, direction, theta_deg=30, k=5))},
        )
    add(
        "closest_modes",
        {"ingredient": "miso", "perspective": perspective, "kind": "factor", "limit": 3},
        {
            "results": [
                {"id": mode_id, "label": label, "score": score}
                for mode_id, label, score in model.closest_mode("miso", kind="factor", k=3)
            ]
        },
    )

for ingredients, options in [
    (["onion", "tomato", "basil"], {}),
    (["onion", "tomato", "basil"], {"candidate_query": "cheese"}),
    (
        ["tomato", "basil"],
        {"candidates": ["parmesan_cheese", "mozzarella_cheese", "feta_cheese", "cheddar_cheese"]},
    ),
    (["chicken"], {"candidates": ["tofu", "tempeh", "eggplant", "cauliflower"]}),
]:
    add(
        "find_pairings",
        {"ingredients": ingredients, "limit": 8, **options},
        {
            "perspectives": {
                p: basket(
                    m, ingredients, options.get("candidates"), options.get("candidate_query", "")
                )
                for p, m in models.items()
            }
        },
    )

dish = ["eggplant", "scallion", "rice", "ginger"]
add(
    "dish_analysis",
    {"ingredients": dish},
    {
        "perspectives": {
            p: {
                "meanPairCosine": float(
                    np.mean(
                        [
                            float(m.vec(a) @ m.vec(b))
                            for i, a in enumerate(dish)
                            for b in dish[i + 1 :]
                        ]
                    )
                )
            }
            for p, m in models.items()
        }
    },
)

add(
    "pairing_score",
    {"ingredient_a": "tomato", "ingredient_b": "basil"},
    {
        "perspectives": {
            p: {"cosine": float(m.vec("tomato") @ m.vec("basil"))} for p, m in models.items()
        }
    },
)
for perspective, model in models.items():
    add(
        "compare_targets",
        {
            "perspective": perspective,
            "target_a": {"kind": "ingredient", "name": "rice"},
            "target_b": {"kind": "ingredient", "name": "lemon"},
        },
        {"cosine": float(model.vec("rice") @ model.vec("lemon"))},
    )

cuisines = {}
for perspective, model in models.items():
    scores = []
    for name, raw in model.supervised_poles.items():
        if name.startswith("cuisine:"):
            pole = raw / np.linalg.norm(raw)
            scores.append({"direction": name, "score": float(model.vec("miso") @ pole)})
    cuisines[perspective] = sorted(scores, key=lambda row: -row["score"])
add("cultural_profile", {"ingredient": "miso"}, {"perspectives": cuisines})

output = {
    "source": {
        "loader": url,
        "sha256": hashlib.sha256(loader).hexdigest(),
        "models": {p: a["revision"] for p, a in manifest["models"].items()},
        "method": (
            "Official Epicure loader/operators; basket queries use the upstream MCP "
            "primary seed centroid. Float comparisons allow 1e-6 for float32 "
            "arithmetic and displayed rounding."
        ),
    },
    "cases": cases,
}
path = Path(__file__).with_name("upstream.json")
path.write_text(json.dumps(output, indent="	") + "\n")
print(f"Wrote {len(cases)} upstream references to {path}")

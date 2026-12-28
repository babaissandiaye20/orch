#!/usr/bin/env python3
"""
Construit data/scores.json : la note de départ de chaque modèle, mise à jour chaque nuit par GitHub Actions.

Sources, dans l'ordre :
  1. Arena (lmarena-ai/leaderboard-dataset sur Hugging Face, CC BY 4.0) : classements par catégorie.
  2. Notre propre base (rapport GET /v1/report du serveur de statistiques, variable STATS_URL) :
     pour les modèles absents d'Arena, et pour tout modèle nouveau dès qu'il a assez d'essais.
Un modèle connu d'aucune source n'apparaît pas : orch l'estime alors d'après son nom, puis d'après vos essais.

Python standard uniquement : rien à installer.
"""
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATASET = "lmarena-ai/leaderboard-dataset"
ROWS = "https://datasets-server.huggingface.co/filter"
# Catégories d'Arena utilisées pour chaque type de tâche d'orch.
ROLES = {
    "architecture": [("text", "hard_prompts"), ("text", "expert")],
    "logic": [("text", "coding"), ("agent", "overall")],
    "design": [("webdev", "overall")],
    "quick": [("text", "overall")],
    "review": [("text", "coding")],
    "research": [("search", "overall"), ("text", "expert")],
}
POWER = [("text", "overall"), ("text", "coding")]
MIN_VOTES = 300      # en dessous, le classement d'Arena n'est pas assez sûr
MIN_RUNS = 5         # essais qu'il nous faut pour noter un modèle nous-mêmes


def norm(name: str) -> str:
    """« Claude Sonnet 5.6 (Medium) » → « claude-sonnet-5-6-medium » ; même règle que src/scores.ts."""
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def base(name: str) -> str:
    """Sans le réglage entre parenthèses : « Claude Sonnet 5.6 (Medium) » → « claude-sonnet-5-6 »."""
    return norm(re.sub(r"\([^)]*\)", "", name))


def get(url: str, tries: int = 6):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"user-agent": "orch-scores"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception as e:  # 429 ou panne passagère : on attend de plus en plus
            if i == tries - 1:
                raise
            time.sleep(2 ** i)


def arena(config: str, category: str) -> list:
    """Lignes de la dernière publication d'Arena pour une catégorie, page par page."""
    rows, offset = [], 0
    where = urllib.parse.quote(f"\"category\"='{category}'")
    while True:
        page = get(f"{ROWS}?dataset={DATASET}&config={config}&split=latest&where={where}&offset={offset}&length=100")
        rows += [r["row"] for r in page.get("rows", [])]
        offset += 100
        if offset >= page.get("num_rows_total", 0):
            return rows
        time.sleep(0.3)


def scaled(rows: list) -> dict:
    """Note de 0 à 1 par modèle : 1 pour le meilleur, 0 au premier quart du classement et en dessous."""
    sure = [r for r in rows if (r.get("vote_count") or 0) >= MIN_VOTES]
    if not sure:
        return {}
    ratings = sorted(r["rating"] for r in sure)
    low, top = ratings[len(ratings) // 4], ratings[-1]
    out = {}
    for r in sure:
        score = max(0.0, min(1.0, (r["rating"] - low) / (top - low))) if top > low else 1.0
        for key in {norm(r["model_name"]), base(r["model_name"])}:
            out[key] = max(out.get(key, 0.0), score)  # plusieurs réglages : on garde le meilleur
    return out


def main() -> int:
    tables, published = {}, None
    for config, category in sorted({c for roles in ROLES.values() for c in roles} | set(POWER)):
        try:
            rows = arena(config, category)
        except Exception as e:
            print(f"arena {config}/{category}: {e}", file=sys.stderr)
            continue
        tables[(config, category)] = scaled(rows)
        published = max([published or ""] + [r.get("leaderboard_publish_date") or "" for r in rows]) or published
        print(f"arena {config}/{category}: {len(rows)} lignes", file=sys.stderr)
    if not tables:
        print("aucune donnée d'Arena : scores.json inchangé", file=sys.stderr)
        return 1

    models = {}
    for key in set().union(*tables.values()):
        roles = {}
        for role, sources in ROLES.items():
            found = [tables[s][key] for s in sources if key in tables.get(s, {})]
            if found:
                roles[role] = round(sum(found) / len(found), 3)
        power = [tables[s][key] for s in POWER if key in tables.get(s, {})]
        if power:
            models[key] = {"power": round(1 + 2 * sum(power) / len(power), 2), "roles": roles, "source": "arena"}

    # Notre base : les modèles qu'Arena ne connaît pas, y compris les nouveaux, dès qu'ils ont assez d'essais.
    ours = 0
    url = os.environ.get("STATS_URL")
    if url:
        try:
            report = get(url.rstrip("/") + "/v1/report")
            per = {}
            for line in report.get("models", []):
                name = line["route"].split(":", 1)[-1].split("/")[-1]
                per.setdefault(norm(name), []).append(line)
            for key, lines in per.items():
                runs = sum(l["runs"] for l in lines)
                if key in models or runs < MIN_RUNS:
                    continue
                roles = {}
                for l in lines:
                    if l["runs"] >= MIN_RUNS:
                        roles[l["role"]] = max(roles.get(l["role"], 0), l["sure"])
                mean = sum(l["sure"] * l["runs"] for l in lines) / runs
                models[key] = {"power": round(1 + 2 * mean, 2), "roles": roles, "source": "orch", "runs": runs}
                ours += 1
        except Exception as e:
            print(f"stats {url}: {e}", file=sys.stderr)

    with open(os.path.join(ROOT, "data", "aliases.json"), encoding="utf-8") as f:
        aliases = {k: v for k, v in json.load(f).items() if not k.startswith("_")}

    out = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sources": [{"name": "Arena", "url": f"https://huggingface.co/datasets/{DATASET}", "license": "CC BY 4.0", "published": published},
                    *([{"name": "orch shared statistics", "models": ours}] if url else [])],
        "aliases": aliases,
        "models": dict(sorted(models.items())),
    }
    with open(os.path.join(ROOT, "data", "scores.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=1, ensure_ascii=False)
        f.write("\n")
    print(f"scores.json : {len(models)} modèles ({ours} de notre base)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

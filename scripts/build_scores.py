#!/usr/bin/env python3
"""
Construit data/scores.json : la note de départ de chaque modèle, mise à jour chaque nuit par GitHub Actions.

Sources, dans l'ordre :
  1. Arena (lmarena-ai/leaderboard-dataset sur Hugging Face, CC BY 4.0) : classements corrigés du style (texte, recherche),
     Code Arena (webdev) et Agent Arena (vraies sessions d'agents de code : réussite, bash, outils, consignes, efficacité).
     Chaque note est prudente (borne défavorable de l'intervalle de confiance) et pondérée selon le type de tâche.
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
# Sources d'Arena par type de tâche, avec leur poids. (jeu, catégorie) → poids.
# - text_style_control et non text : Arena corrige le biais des votants pour les réponses longues et mises en forme
#   (c'est son classement par défaut depuis mai 2025).
# - agent_* : Agent Arena mesure de vraies sessions d'agents de code (réussite de la tâche, fiabilité des commandes bash,
#   outils inventés, respect des consignes, efficacité des appels d'outils) : c'est ce que font les agents d'orch.
ROLES = {
    "architecture": {("text_style_control", "hard_prompts"): 2, ("text_style_control", "expert"): 2,
                     ("agent_capability", "work"): 1, ("agent_task_outcome", "work"): 1},
    "logic": {("agent_task_outcome", "code"): 3, ("agent_capability", "code"): 2, ("text_style_control", "coding"): 2,
              ("agent_bash_reliability", "overall"): 1, ("agent_tool_hallucination", "overall"): 1, ("agent_tool_efficiency", "code"): 1},
    "design": {("webdev", "overall"): 3, ("webdev", "webdev-react"): 1, ("agent_task_outcome", "code"): 1},
    "quick": {("text_style_control", "overall"): 1, ("agent_tool_efficiency", "code"): 2, ("agent_task_outcome", "chat"): 1},
    "review": {("text_style_control", "coding"): 2, ("text_style_control", "hard_prompts"): 1,
               ("agent_steerability", "overall"): 1, ("agent_tool_hallucination", "overall"): 1},
    "research": {("search_style_control", "overall"): 3, ("text_style_control", "expert"): 1, ("agent_task_outcome", "work"): 1},
}
POWER = {("agent", "overall"): 3, ("agent_task_outcome", "code"): 2, ("text_style_control", "overall"): 1, ("text_style_control", "coding"): 1}
MIN_VOTES = 300      # Bradley-Terry : en dessous, le classement n'est pas assez sûr
MIN_SESSIONS = 100   # Agent Arena : sessions minimum pour un modèle
PRIOR = 1.0          # poids d'une note « moyenne » (0,5) ajoutée à chaque calcul : peu de preuves → note proche du milieu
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


_cache: dict = {}


def arena_all(config: str) -> list:
    """Toute la dernière publication d'un jeu d'Arena : le fichier Parquet en une requête (pyarrow), sinon page par page."""
    if config in _cache:
        return _cache[config]
    rows = []
    try:
        import io
        import pyarrow.parquet as pq  # installé par le workflow ; facultatif en local
        urls = get(f"https://huggingface.co/api/datasets/{DATASET}/parquet/{config}/latest")
        for url in urls:
            req = urllib.request.Request(url, headers={"user-agent": "orch-scores"})
            with urllib.request.urlopen(req, timeout=120) as r:
                rows += pq.read_table(io.BytesIO(r.read())).to_pylist()
    except ImportError:
        offset = 0
        while True:
            page = get(f"https://datasets-server.huggingface.co/rows?dataset={DATASET}&config={config}&split=latest&offset={offset}&length=100")
            rows += [r["row"] for r in page.get("rows", [])]
            offset += 100
            if offset >= page.get("num_rows_total", 0):
                break
            time.sleep(0.5)
    _cache[config] = rows
    return rows


def arena(config: str, category: str) -> list:
    return [r for r in arena_all(config) if r.get("category") == category]


def value_columns(row: dict):
    """Colonnes de la note et de son intervalle à 95 %, selon le type de tableau (Bradley-Terry, IPS, index)."""
    for v, lo, hi in (("rating", "rating_lower", "rating_upper"), ("index_score", "index_score_ci_lower", "index_score_ci_upper"),
                      ("score", "score_ci_lower", "score_ci_upper")):
        if row.get(v) is not None:
            return v, lo, hi
    return None


def enough(row: dict) -> bool:
    if "vote_count" in row:
        return (row.get("vote_count") or 0) >= MIN_VOTES
    return (row.get("session_count") or 0) >= MIN_SESSIONS or (row.get("observation_count") or 0) >= 10 * MIN_SESSIONS


def scaled(rows: list) -> dict:
    """Note de 0 à 1 par modèle, prudente : la borne défavorable de l'intervalle de confiance, pas la note moyenne.
    Un modèle peu mesuré, à l'intervalle large, descend donc d'office. Le sens se lit dans le rang (1 = meilleur).
    1 pour le meilleur, 0 au 10e centile et en dessous."""
    sure = [r for r in rows if enough(r) and value_columns(r)]
    if len(sure) < 5:
        return {}
    v, lo, hi = value_columns(sure[0])
    ranked = sorted(sure, key=lambda r: r.get("rank") or 0)
    higher = (ranked[0][v] or 0) >= (ranked[-1][v] or 0)
    def safe(r):
        bound = r.get(lo if higher else hi)
        x = bound if bound is not None else r[v]
        return x if higher else -x
    values = sorted(safe(r) for r in sure)
    low, top = values[len(values) // 10], values[-1]
    per_name = {}
    for r in sure:
        score = max(0.0, min(1.0, (safe(r) - low) / (top - low))) if top > low else 1.0
        per_name.setdefault(norm(r["model_name"]), []).append(score)
        per_name.setdefault("~" + base(r["model_name"]), []).append(score)
    out = {}
    for key, scores in per_name.items():
        if key.startswith("~"):
            # Nom sans réglage (« claude-sonnet-5-6 ») : la médiane de ses réglages, pas le meilleur (Max surestimerait le réglage par défaut).
            name, s = key[1:], sorted(scores)
            out.setdefault(name, s[len(s) // 2])
        else:
            out[key] = max(scores)
    return out


def blend(tables: dict, key: str, weights: dict):
    """Moyenne pondérée des sources qui connaissent le modèle, tirée vers 0,5 quand il y a peu de preuves.
    Renvoie (note, poids des preuves), ou None sans aucune source."""
    found = [(w, tables[s][key]) for s, w in weights.items() if key in tables.get(s, {})]
    if not found:
        return None
    weight = sum(w for w, _ in found)
    return (sum(w * x for w, x in found) + PRIOR * 0.5) / (weight + PRIOR), weight


def main() -> int:
    tables, published, per_task = {}, None, {}
    wanted = {src for roles in ROLES.values() for src in roles} | set(POWER)
    for config, category in sorted(wanted):
        try:
            rows = arena(config, category)
        except Exception as e:
            print(f"arena {config}/{category}: {e}", file=sys.stderr)
            continue
        tables[(config, category)] = scaled(rows)
        published = max([published or ""] + [r.get("leaderboard_publish_date") or "" for r in rows]) or published
        print(f"arena {config}/{category}: {len(rows)} lignes, {len(tables[(config, category)])} modèles notés", file=sys.stderr)
        if config == "agent":
            # Tokens écrits et coût médians par tâche d'agent : l'efficacité mesurée sur de vraies sessions.
            for r in rows:
                if enough(r) and r.get("output_tokens_per_task_p50"):
                    per_task[norm(r["model_name"])] = {"outputTokens": int(r["output_tokens_per_task_p50"]),
                                                       **({"cost": round(r["cost_per_task_p50"], 3)} if r.get("cost_per_task_p50") else {})}
    if not tables:
        print("aucune donnée d'Arena : scores.json inchangé", file=sys.stderr)
        return 1

    models = {}
    for key in set().union(*tables.values()):
        power = blend(tables, key, POWER)
        if not power:
            continue
        roles = {}
        for role, weights in ROLES.items():
            got = blend(tables, key, weights)
            if got:
                roles[role] = round(got[0], 3)
        signals = sum(1 for t in tables.values() if key in t)
        models[key] = {"power": round(1 + 2 * power[0], 2), "roles": roles, "source": "arena", "signals": signals,
                       **({"perTask": per_task[key]} if key in per_task else {})}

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
                # Efficacité : tokens médians (entrée + sortie) des essais réussis, par type de tâche, pour tout modèle mesuré.
                # Médiane pondérée par le nombre d'essais (pas le minimum : une ligne truquée ne doit pas fixer la valeur),
                # et seulement des totaux plausibles, dans les bornes que le client accepte.
                per_role = {}
                for l in lines:
                    tin, tout = l.get("tokensIn"), l.get("tokensOut")
                    if l["runs"] >= MIN_RUNS and isinstance(tin, (int, float)) and isinstance(tout, (int, float)) and 100 <= tin + tout < 1e9:
                        per_role.setdefault(l["role"], []).extend([int(tin + tout)] * min(int(l["runs"]), 50))
                spent = {r: sorted(v)[len(v) // 2] for r, v in per_role.items()}
                if spent and key in models:
                    models[key]["tokens"] = {r: int(v) for r, v in spent.items()}
                runs = sum(l["runs"] for l in lines)
                if key in models or runs < MIN_RUNS:
                    continue
                roles = {}
                for l in lines:
                    if l["runs"] >= MIN_RUNS:
                        roles[l["role"]] = max(roles.get(l["role"], 0), l["sure"])
                mean = sum(l["sure"] * l["runs"] for l in lines) / runs
                models[key] = {"power": round(1 + 2 * mean, 2), "roles": roles, "source": "orch", "runs": runs, **({"tokens": {r: int(v) for r, v in spent.items()}} if spent else {})}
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

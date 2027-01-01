"""Prépare data/shared.json depuis la zone d'attente (GET /v1/vetted du serveur de statistiques).

Ce fichier n'est jamais publié directement : le robot ouvre une pull request, qu'un mainteneur relit.
build_scores.py ne lit que la version fusionnée. Bibliothèque standard seulement.
"""
import json
import os
import re
import sys
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROLES = {"architecture", "logic", "design", "quick", "review", "research"}
NAME = re.compile(r"[\w.:/@+-]{1,120}", re.ASCII)
MIN_INSTALLS, MIN_RUNS, MAX_BYTES = 3, 9, 5_000_000


def whole(x, low, high):
    return isinstance(x, int) and not isinstance(x, bool) and low <= x < high


def select(lines) -> dict:
    """Recontrôle chaque ligne (le serveur n'est pas cru sur parole) et la range par modèle puis par type de tâche."""
    models = {}
    for l in lines if isinstance(lines, list) else []:
        if not isinstance(l, dict) or not isinstance(l.get("route"), str) or not NAME.fullmatch(l["route"]) or l.get("role") not in ROLES:
            continue
        q = l.get("quality")
        if isinstance(q, bool) or not isinstance(q, (int, float)) or not 0 <= q <= 1:
            continue
        if not whole(l.get("installs"), MIN_INSTALLS, 10**7) or not whole(l.get("runs"), MIN_RUNS, 10**9):
            continue
        name = l["route"].split(":", 1)[-1].split("/")[-1]
        if not name or name == "default":
            continue
        line = {"quality": round(q, 3), "installs": l["installs"], "runs": l["runs"]}
        if whole(l.get("tokens"), 100, 10**9):
            line["tokens"] = l["tokens"]
        # Le même modèle vu par plusieurs CLI : on garde la mesure confirmée par le plus d'installations.
        roles = models.setdefault(name, {})
        if l["role"] not in roles or roles[l["role"]]["installs"] < line["installs"]:
            roles[l["role"]] = line
    return {k: dict(sorted(v.items())) for k, v in sorted(models.items())}


def main() -> int:
    url = os.environ.get("STATS_URL", "").rstrip("/") + "/v1/vetted"
    if urllib.parse.urlsplit(url).scheme != "https":
        print("STATS_URL must be https", file=sys.stderr)
        return 1
    with urllib.request.urlopen(url, timeout=30) as r:
        if urllib.parse.urlsplit(r.url).scheme != "https":
            raise ValueError("redirected away from https")
        raw = r.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("answer too large")
    models = select(json.loads(raw).get("models"))
    if not models:
        print("nothing confirmed yet")
        return 0
    with open(os.path.join(ROOT, "data", "shared.json"), "w", encoding="utf-8") as f:
        json.dump({"models": models}, f, indent=1)
        f.write("\n")
    print(len(models), "models")
    return 0


if __name__ == "__main__":
    sys.exit(main())

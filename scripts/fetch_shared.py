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
CLIS = {"claude", "opencode", "kiro-cli", "agy", "codex"}
NAME = re.compile(r"[\w.:/@+-]{1,120}", re.ASCII)
MIN_INSTALLS, MIN_RUNS, MAX_BYTES, MAX_BODY = 3, 9, 5_000_000, 60_000


def whole(x, low, high):
    return isinstance(x, int) and not isinstance(x, bool) and low <= x < high


def norm(name: str) -> str:
    """« Claude Sonnet 5.6 (Medium) » → « claude-sonnet-5-6-medium » ; même règle que src/scores.ts."""
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def select(lines):
    """Recontrôle chaque ligne (le serveur n'est pas cru sur parole). Renvoie les mesures par modèle et type de tâche, et les conflits."""
    groups = {}
    for l in lines if isinstance(lines, list) else []:
        if not isinstance(l, dict) or not isinstance(l.get("route"), str) or not NAME.fullmatch(l["route"]) or l.get("role") not in ROLES:
            continue
        q = l.get("quality")
        if isinstance(q, bool) or not isinstance(q, (int, float)) or not 0 <= q <= 1:
            continue
        if not whole(l.get("installs"), MIN_INSTALLS, 10**7) or not whole(l.get("runs"), MIN_RUNS, 10**9):
            continue
        cli, _, model = l["route"].partition(":")
        key = norm(model.split("/")[-1])
        if cli not in CLIS or not key or key == "default":
            continue
        line = {"quality": round(q, 3), "installs": l["installs"], "runs": l["runs"], "route": l["route"]}
        if whole(l.get("tokens"), 100, 10**9):
            line["tokens"] = l["tokens"]
        groups.setdefault(key, {}).setdefault(l["role"], []).append(line)
    models, conflicts = {}, []
    for key, roles in sorted(groups.items()):
        for role, found in sorted(roles.items()):
            # Le même modèle vu par plusieurs CLI : la mesure la plus confirmée. Si une autre la contredit, elle ne reste
            # que si elle a trois fois plus d'installations ; dans tous les cas, le relecteur voit le conflit.
            found.sort(key=lambda l: (-l["installs"], l["route"]))
            best, against = found[0], [l for l in found[1:] if abs(l["quality"] - found[0]["quality"]) > 0.2]
            keep = all(best["installs"] >= 3 * l["installs"] for l in against)
            if against:
                conflicts.append(f"{key} / {role} ({'kept the first' if keep else 'left out'}): "
                                 + ", ".join(f"{l['route']} = {l['quality']} ({l['installs']} installs)" for l in [best, *against][:6])
                                 + (f", and {len(against) - 5} more routes" if len(against) > 5 else ""))
            if keep:
                models.setdefault(key, {})[role] = best
    return models, conflicts


def body(conflicts) -> str:
    """Le texte de la pull request. Trop de conflits pour tout montrer : on s'arrête, plutôt que d'en cacher au relecteur."""
    text = ("Results sent by orch users, confirmed by at least 3 installs (one vote each, median). Check for odd model names "
            "or sudden jumps before merging. The next nightly run uses the merged file.\n")
    if conflicts:
        text += f"\n**Conflicting measures ({len(conflicts)})**\n\n```\n" + "\n".join(conflicts) + "\n```\n"
    if len(text) > MAX_BODY:
        raise ValueError(f"{len(conflicts)} conflicts do not fit in a pull request: look at the stats server first")
    return text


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
    models, conflicts = select(json.loads(raw).get("models"))
    if not models:
        print("nothing confirmed yet")
        return 0
    with open(os.path.join(ROOT, "data", "shared.json"), "w", encoding="utf-8") as f:
        json.dump({"models": models}, f, indent=1)
        f.write("\n")
    print(len(models), "models")
    if len(sys.argv) > 1:
        text = body(conflicts)
        with open(sys.argv[1], "w", encoding="utf-8") as f:
            f.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())

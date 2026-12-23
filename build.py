"""Build collection-tag.xpi from the current source files."""

import json
import os
import shutil
import subprocess
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


def main():
    root = Path(__file__).resolve().parent
    files = (
        "manifest.json",
        "bootstrap.js",
        "prefs.js",
        "content/collectionTag.js",
        "content/preferences.xhtml",
        "content/preferences.js",
        "content/preferences.css",
        "content/icons/icon.svg",
        "content/icons/icon48.png",
        "content/icons/icon96.png",
    )
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    zotero = manifest.get("applications", {}).get("zotero", {})
    for field in ("id", "update_url", "strict_min_version", "strict_max_version"):
        if not isinstance(zotero.get(field), str) or not zotero[field].strip():
            raise SystemExit(f"manifest.json: applications.zotero.{field} is required")
    if not zotero["update_url"].startswith("https://"):
        raise SystemExit("manifest.json: applications.zotero.update_url must use HTTPS")

    node = shutil.which("node")
    if node:
        for name in files:
            if name.endswith(".js") and name != "prefs.js":
                subprocess.run([node, "--check", str(root / name)], check=True)

    # Write staged file directly in root so it inherits the project folder ACL on Windows
    # (TemporaryDirectory creates a restrictive private ACL that survives Path.replace).
    target = root / "collection-tag.xpi"
    staged = root / f".{target.name}.{os.getpid()}.tmp"
    try:
        with ZipFile(staged, "w", compression=ZIP_DEFLATED) as package:
            for name in files:
                package.write(root / name, arcname=name)
        staged.replace(target)
    finally:
        if staged.exists():
            staged.unlink()


if __name__ == "__main__":
    main()

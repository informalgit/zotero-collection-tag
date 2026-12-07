"""Build collection-tag.xpi from the current source files."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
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
    )
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    zotero = manifest.get("applications", {}).get("zotero", {})
    for field in ("id", "update_url", "strict_min_version", "strict_max_version"):
        if not isinstance(zotero.get(field), str) or not zotero[field].strip():
            raise SystemExit(f"manifest.json: applications.zotero.{field} is required")
    if not zotero["update_url"].startswith("https://"):
        raise SystemExit("manifest.json: applications.zotero.update_url must use HTTPS")

    with TemporaryDirectory(dir=root) as directory:
        target = root / "collection-tag.xpi"
        staged = Path(directory) / target.name
        with ZipFile(staged, "w", compression=ZIP_DEFLATED) as package:
            for name in files:
                package.write(root / name, arcname=name)
        staged.replace(target)


if __name__ == "__main__":
    main()

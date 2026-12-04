"""Build a private, one-folder submission ZIP using only Python's standard library."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED


ROOT = Path(__file__).resolve().parents[1]
DESTINATION = ROOT / "AmanKundal_P1.zip"
FOLDER = "AmanKundal_P1"
ROOT_FILES = {
    ".dockerignore", ".gitignore", "Dockerfile", "README.md", "consistency.md",
    "compose.yaml", "compose.test.yaml", "compose.ui-test.yaml", "compose.ui-smoke.yaml", "package.json", "package-lock.json",
}
DIRECTORIES = ("src", "migrations", "harness", "test", "docs", "tools", "ui", "postman")
EXCLUDED_PARTS = {"__pycache__", "node_modules", ".git", ".local-pg", "verification", "dist", "test-results", "playwright-report", ".vite"}


files = [ROOT / name for name in sorted(ROOT_FILES)]
for directory in DIRECTORIES:
    files.extend(path for path in sorted((ROOT / directory).rglob("*"))
                 if path.is_file() and not EXCLUDED_PARTS.intersection(path.parts)
                 and path.suffix not in {".pyc", ".zip", ".log", ".key", ".pem"}
                 and not path.name.startswith(".env"))
for path in files:
    if not path.is_file():
        raise FileNotFoundError(path)

with ZipFile(DESTINATION, "w", ZIP_DEFLATED, compresslevel=9) as archive:
    for path in files:
        archive.write(path, f"{FOLDER}/{path.relative_to(ROOT).as_posix()}")
with ZipFile(DESTINATION) as archive:
    names = archive.namelist()
    assert archive.testzip() is None
    assert len(names) == len(set(names))
    assert all(name.startswith(FOLDER + "/") for name in names)
    assert not any(EXCLUDED_PARTS.intersection(Path(name).parts) for name in names)
    assert f"{FOLDER}/docs/Aptos_P1_Design.pdf" in names
print(f"Created {DESTINATION} with {len(files)} files ({DESTINATION.stat().st_size} bytes)")

"""Build the offline MV3 package from pinned Git objects. No downloads or local profiles."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from optimize_pob import optimize
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
ENGINE = Path(os.getenv("POE_ENGINE", ROOT.parent / "Pathofexile2BuildEngine"))
POB = Path(os.getenv("POB_ROOT", ENGINE / "vendor/PathOfBuilding-PoE2"))
REV = "619b4e80d4c8e90079dd3c6d21d6815f825445a8"
PACKAGER = "9af6a1d6f65ce78c434d6ba45a7c25b7dd7df56f"


def export(repo, revision, dest, *entries):
    with subprocess.Popen(["git", "-C", repo, "archive", revision, *entries], stdout=subprocess.PIPE) as proc:
        with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
            for entry in archive:
                if entry.isfile() and entry.name.endswith((".lua", ".py", "LICENSE.md", "LICENSE")):
                    archive.extract(entry, dest, filter="data")
        if proc.wait():
            raise SystemExit("Missing reviewed dependency " + revision)


def build(stage):
    shutil.copytree(ROOT / "extension", stage)
    lab = stage / "lab"
    lab.mkdir()
    for name in ("connect.js", "controller.js", "worker.js", "pool.js", "rows.js", "runtime.js", "compare.lua"):
        shutil.copyfile(ROOT / "lab" / name, lab / name)
    if REV not in (lab / "controller.js").read_text(encoding="utf-8"):
        raise ValueError("Update the paired Overlay comparison revision")
    moon = ROOT / "node_modules/wasmoon"
    if json.loads((moon / "package.json").read_text())["version"] != "1.16.0":
        raise SystemExit("Run npm ci --ignore-scripts first")
    for name in ("dist/index.js", "dist/glue.wasm", "LICENSE"):
        shutil.copy(moon / name, lab)
    with tempfile.TemporaryDirectory() as work:
        engine, pob = Path(work) / "engine", Path(work) / "pob"
        export(ENGINE, PACKAGER, engine, "src/poe2_engine", "lua", "LICENSE")
        export(POB, REV, pob, "src", "runtime/lua", "LICENSE.md")
        sys.path.insert(0, str(engine / "src"))
        from poe2_engine.wasm_packager import _collect_pob2_headless_files
        files = _collect_pob2_headless_files(pob, "1_0")
        files.pop("engine_bridge.lua", None)
        files = {k: v for k, v in sorted(files.items()) if k.endswith(".lua") and "/cache/" not in k}
        if not {"HeadlessWrapper.lua", "dkjson.lua", "TreeData/1_0/tree.lua"} <= files.keys():
            raise ValueError("Incomplete PoB2 inputs")
        shutil.copy(pob / "LICENSE.md", lab)
        shutil.copyfile(engine / "LICENSE", lab / "engine-LICENSE.txt")
        bundle = gzip.compress(json.dumps(files, ensure_ascii=False).encode(), 5, mtime=0)
        (lab / "pob.gz").write_bytes(bundle)
        optimize(files, lab)
        bundle = gzip.compress(json.dumps(files, ensure_ascii=False).encode(), 5, mtime=0)
        (lab / "pob.gz").write_bytes(bundle)
        stamp = dict(preview=REV, packager=PACKAGER, tree="1_0", browserSha256=hashlib.sha256(bundle).hexdigest())
        (lab / "comparison-version.json").write_text(json.dumps(stamp, indent=2))
    (lab / "offscreen.html").write_text('<!doctype html><script src="pool.js"></script>')
    manifest = json.loads((stage / "manifest.json").read_text(encoding="utf-8"))
    manifest["permissions"].append("offscreen")
    manifest["optional_host_permissions"] = ["http://127.0.0.1/*"]
    scripts, = [s for s in manifest["content_scripts"] if "src/content-trade.js" in s["js"]]
    scripts["js"].insert(0, "lab/rows.js")
    (stage / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    popup = stage / "src/popup.html"
    popup.write_text(popup.read_text(encoding="utf-8").replace("</body>", '<script src="../lab/connect.js"></script></body>'), encoding="utf-8")
    with (stage / "src/background.js").open("a", encoding="utf-8") as out:
        out.write('\nimport "../lab/controller.js";\n')


if __name__ == "__main__":
    dest = ROOT / "dist/pob-lab"
    dest.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        stage = Path(temp) / "extension"
        build(stage)
        if dest.exists():
            if dest.is_symlink() or dest.is_junction() or not (dest / "lab/comparison-version.json").is_file():
                raise SystemExit("Refusing to overwrite an unmanaged build")
            dest.rename(Path(temp) / "old")
        stage.rename(dest)

"""Export the three datasets and this public bridge into the browser runtime."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BRIDGE = ('__init__.py', 'api.py')


def runtime_files(source):
    """What the generator reads in the browser: the tree generator with its catalogues, the task
    library and the corpus its text comes from. Formal proofs, tests and reports stay out."""
    source = Path(source)
    composite = source / 'composite_dataset'
    subjects = source / 'template_dataset/subjects'
    paths = [composite / name for name in (
        '__init__.py', 'data/task_ports.jsonl', 'data/task_roles.json', 'tools/__init__.py', 'tools/tree_gen.py')]
    paths += sorted(path for path in (composite / 'tree').glob('*.py') if path.name != 'lean_certs.py')
    paths += [source / 'template_dataset' / name for name in ('__init__.py', 'core.py', 'numeric.py')]
    paths += sorted(subjects.glob('*/catalog.jsonl'))
    # One template and one solver per task; the test of a task is not run here.
    paths += sorted(path for path in subjects.rglob('*.py') if path.name != 'test.py')
    paths += [source / 'sourse_dataset' / split / 'problems.jsonl' for split in ('train', 'test')]
    paths += [source / 'sourse_dataset/tools' / name for name in ('LICENSE.MATH', 'source.lock.json')]
    return paths


def export_runtime(source, public=ROOT):
    source, public = Path(source), Path(public)
    paths = runtime_files(source)
    entries = {path.relative_to(source).as_posix(): path.read_bytes() for path in paths}
    for name in BRIDGE:
        entries['math_demo/' + name] = (public / 'python/math_demo' / name).read_bytes()
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=source, text=True).strip()
    archive_path = public / 'runtime.zip'
    with zipfile.ZipFile(archive_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name, contents in sorted(entries.items()):
            entry = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, contents, compresslevel=9)
    manifest = {
        'format': 'math-demo-runtime-1', 'source_commit': commit,
        'sha256': sha256(archive_path.read_bytes()).hexdigest(),
        'bytes': archive_path.stat().st_size,
        'files': {name: sha256(contents).hexdigest() for name, contents in sorted(entries.items())},
    }
    (public / 'runtime.json').write_text(json.dumps(manifest, indent=2) + '\n')
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source_checkout', type=Path)
    parser.add_argument('public_checkout', type=Path, nargs='?', default=ROOT)
    args = parser.parse_args()
    manifest = export_runtime(args.source_checkout, args.public_checkout)
    print(f"Exported {len(manifest['files'])} files, {manifest['bytes']} bytes; SHA256 {manifest['sha256']}")


if __name__ == '__main__':
    main()

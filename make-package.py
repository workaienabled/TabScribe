#!/usr/bin/env python3
"""Build immutable, versioned Web Store, unpacked-extension, and source ZIPs."""
from pathlib import Path
import argparse
import hashlib
import io
import json
import re
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parent
OUT = ROOT / 'artifacts' / 'releases'


def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT).decode().strip()


def build(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        for destination, data in sorted(entries.items()):
            info = zipfile.ZipInfo(destination, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    payload = buffer.getvalue()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        assert archive.testzip() is None
        assert len(archive.namelist()) == len(entries)
        assert set(archive.namelist()) == set(entries)
        for destination, data in entries.items():
            assert archive.read(destination) == data, destination
    return payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--allow-dirty', action='store_true',
                        help='Package reviewed working-tree changes without committing them.')
    parser.add_argument('--include', action='append', default=[], metavar='PATH',
                        help='Explicitly include a new, untracked source file (repeatable).')
    args = parser.parse_args()
    branch = git('branch', '--show-current')
    changes = git('status', '--porcelain')
    if changes and not args.allow_dirty:
        raise SystemExit('Commit verified source changes or explicitly use --allow-dirty.')
    names = set(git('ls-files', '-z').rstrip('\0').split('\0')) | set(args.include)
    # Read each input once so every package contains the same snapshot.
    files = {}
    for name in sorted(names):
        path = ROOT / name
        if (not name or Path(name).is_absolute() or '..' in Path(name).parts
                or '.git' in Path(name).parts or not path.is_file()
                or path.is_symlink() or not path.resolve().is_relative_to(ROOT)):
            raise SystemExit(f'Invalid package input: {name!r}')
        files[name] = path.read_bytes()
    manifest = json.loads(files['extension/manifest.json'])
    version = manifest.get('version', '')
    if (not isinstance(version, str)
            or not re.fullmatch(r'(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){0,3}', version)
            or any(int(part) > 65535 for part in version.split('.'))
            or not any(int(part) for part in version.split('.'))):
        raise SystemExit(f'Invalid extension version: {version!r}')
    extension = {name.removeprefix('extension/'): data
                 for name, data in files.items() if name.startswith('extension/')}
    variants = {
        'webstore': extension,
        'extension': {'tabscribe-extension/' + name: data for name, data in extension.items()},
        'source': {'tabscribe/' + name: data for name, data in files.items()},
    }
    out = OUT / version
    outputs = {}
    packages = []
    for kind, entries in variants.items():
        path = out / f'tabscribe-{kind}-{version}.zip'
        payload = build(entries)
        outputs[path] = payload
        packages.append({'kind': kind, 'path': str(path), 'files': len(entries),
                         'bytes': len(payload), 'sha256': hashlib.sha256(payload).hexdigest()})
    report = {'version': version, 'branch': branch, 'commit': git('rev-parse', 'HEAD'),
              'dirty': bool(changes), 'changes': changes, 'packages': packages,
              'integrity': 'Every archive entry compared byte-for-byte to the source snapshot.'}
    text = json.dumps(report, indent=2) + '\n'
    outputs[out / 'package-report.json'] = text.encode()
    # Refuse a changed release before writing any of its artifacts. Identical
    # rebuilds are harmless; different bytes require a new manifest version.
    for path, data in outputs.items():
        if path.exists() and path.read_bytes() != data:
            raise SystemExit(f'Release artifact already exists with different content: {path}. Bump the version.')
    for name, data in files.items():
        if (ROOT / name).read_bytes() != data:
            raise SystemExit(f'Source changed during packaging: {name}. Retry after editing stops.')
    out.mkdir(parents=True, exist_ok=True)
    for path, data in outputs.items():
        if not path.exists():
            with path.open('xb') as destination:
                destination.write(data)
        assert path.read_bytes() == data, path
    print(text, end='')


if __name__ == '__main__':
    main()

"""Exercise release packaging in a disposable repository, never the user's index."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from typing import Any
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='tabscribe-package-test-')
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        shutil.copy(ROOT / 'make-package.py', self.root)
        shutil.copytree(ROOT / 'extension', self.root / 'extension')
        (self.root / 'README.md').write_text('Release packaging fixture.\n')
        (self.root / '.gitignore').write_text('artifacts/\n*.zip\n.env\n')
        self.git('init', '-b', 'master')
        self.git('add', '.')
        self.git('-c', 'user.name=Package Test', '-c', 'user.email=test@example.invalid',
                 'commit', '-qm', 'Release fixture')
        self.version = json.loads((self.root / 'extension/manifest.json').read_text())['version']
        self.out = self.root / 'artifacts/releases' / self.version

    def git(self, *args):
        return subprocess.run(['git', *args], cwd=self.root, capture_output=True,
                              text=True, check=True).stdout

    def package(self, *args, success=True) -> Any:
        proc = subprocess.run([sys.executable, 'make-package.py', *args], cwd=self.root,
                              capture_output=True, text=True)
        if success:
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            return json.loads(proc.stdout)
        self.assertNotEqual(proc.returncode, 0, proc.stdout)
        return proc

    def test_versioned_webstore_zip_has_only_runtime_files_at_root(self):
        report = self.package()
        self.assertEqual(report['version'], self.version)
        expected = {p.relative_to(self.root / 'extension').as_posix(): p.read_bytes()
                    for p in (self.root / 'extension').rglob('*') if p.is_file()}
        path = self.out / f'tabscribe-webstore-{self.version}.zip'
        with zipfile.ZipFile(path) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(set(archive.namelist()), set(expected))
            for name, data in expected.items():
                self.assertEqual(archive.read(name), data, name)
        with zipfile.ZipFile(self.out / f'tabscribe-source-{self.version}.zip') as archive:
            for name, data in expected.items():
                self.assertEqual(archive.read('tabscribe/extension/' + name), data)
        entry = next(p for p in report['packages'] if p['kind'] == 'webstore')
        self.assertEqual(entry['sha256'], hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertFalse(report['dirty'])

    def test_repeat_build_is_identical_and_changed_release_cannot_replace_it(self):
        self.package()
        original = {p.name: p.read_bytes() for p in self.out.iterdir()}
        self.package()
        self.assertEqual(original, {p.name: p.read_bytes() for p in self.out.iterdir()})
        with (self.root / 'extension/sidepanel.css').open('a') as f:
            f.write('\n/* A different release must use a new version. */\n')
        proc = self.package('--allow-dirty', success=False)
        self.assertIn('already exists', proc.stderr)
        self.assertEqual(original, {p.name: p.read_bytes() for p in self.out.iterdir()})

    def test_dirty_build_requires_opt_in_and_records_its_status(self):
        (self.root / 'README.md').write_text('Changed release documentation.\n')
        self.package(success=False)
        report = self.package('--allow-dirty')
        self.assertTrue(report['dirty'])
        self.assertIn('README.md', report['changes'])

    def test_untracked_files_require_explicit_inclusion(self):
        (self.root / 'release-notes.md').write_text('New notes.\n')
        (self.root / 'unrelated.txt').write_text('Not release input.\n')
        report = self.package('--allow-dirty', '--include', 'release-notes.md')
        self.assertTrue(report['dirty'])
        with zipfile.ZipFile(self.out / f'tabscribe-source-{self.version}.zip') as archive:
            self.assertEqual(archive.read('tabscribe/release-notes.md'), b'New notes.\n')
            self.assertNotIn('tabscribe/unrelated.txt', archive.namelist())

    def test_invalid_manifest_version_is_rejected(self):
        path = self.root / 'extension/manifest.json'
        manifest = json.loads(path.read_text())
        for version in ['1.0.01', '1.0.65536', '0.0.0', '../release', '1.0.0.0.1']:
            with self.subTest(version=version):
                manifest['version'] = version
                path.write_text(json.dumps(manifest))
                proc = self.package('--allow-dirty', success=False)
                self.assertIn('Invalid extension version', proc.stderr)
        self.assertFalse((self.root / 'artifacts').exists())


if __name__ == '__main__':
    unittest.main()

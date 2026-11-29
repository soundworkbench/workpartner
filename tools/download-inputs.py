"""Download versioned HTTPS build inputs, verify archive SHA-256, then unpack safely."""
import argparse
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import tempfile
import lzma
from urllib.parse import urlsplit
from urllib.request import urlopen


def relative(value):
    """Accept a nonempty portable relative destination, without traversal."""
    path = PurePosixPath(value)
    if not value or path.is_absolute() or '..' in path.parts or '\\' in value:
        raise ValueError('invalid artifact destination')
    return path


def download(entry, destination):
    """Verify the complete downloaded bytes before writing any package files."""
    url = urlsplit(entry['url'])
    if (url.scheme != 'https' or not url.hostname or url.username or url.password
            or not entry['version'] or not re.fullmatch(r'[0-9a-f]{64}', entry['sha256'])):
        raise ValueError('build input requires version, HTTPS URL and SHA-256')
    # The desktop deb is only a source for the browser renderer.  Place the
    # selected renderer directly beside the server's ``out/main`` tree so the
    # packaged launcher can discover it as ``out/web``.  Keep the lock name
    # ``orca-web`` separate from the on-disk server package path.
    if entry['format'] == 'deb-renderer':
        target = destination / 'orca' / 'out' / 'web'
    else:
        target = destination / relative(entry['destination'])
    with tempfile.TemporaryFile() as payload:
        digest = hashlib.sha256()
        with urlopen(entry['url'], timeout=60) as response:
            if urlsplit(response.url).scheme != 'https':
                raise ValueError('build input redirected away from HTTPS')
            while chunk := response.read(1024 * 1024):
                payload.write(chunk)
                digest.update(chunk)
        digest_hex = digest.hexdigest()
        if digest_hex != entry['sha256']:
            raise ValueError('build input SHA-256 mismatch')
        if 'bytes' in entry and (type(entry.get('bytes')) is not int or payload.tell() != entry['bytes']):
            raise ValueError('build input byte length mismatch')
        payload.seek(0)
        if entry['format'] == 'file':
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as output:
                shutil.copyfileobj(payload, output)
            target.chmod(0o755)
        elif entry['format'] == 'tar-member':
            member_name = str(relative(entry['member']))
            with tarfile.open(fileobj=payload) as archive:
                matches = [member for member in archive if member.name == member_name]
                if len(matches) != 1 or not matches[0].isfile():
                    raise ValueError('archive must contain exactly one regular selected member')
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(matches[0]) as source, target.open('xb') as output:
                    shutil.copyfileobj(source, output)
                target.chmod(0o755)
        elif entry['format'] == 'tar':
            strip = entry['stripComponents']
            if type(strip) is not int or strip < 0:
                raise ValueError('invalid archive stripComponents')
            replacements = entry.get('symlinkReplacements', {})
            links = {}
            with tarfile.open(fileobj=payload) as archive:
                for member in archive:
                    parts = relative(member.name).parts[strip:]
                    if not parts:
                        continue
                    output = target.joinpath(*parts)
                    if member.isdir():
                        output.mkdir(parents=True, exist_ok=True)
                    elif member.isfile():
                        output.parent.mkdir(parents=True, exist_ok=True)
                        with archive.extractfile(member) as source, output.open('xb') as stream:
                            shutil.copyfileobj(source, stream)
                        output.chmod(0o755 if member.mode & 0o111 else 0o644)
                    elif member.issym() and member.name in replacements:
                        replacement = replacements[member.name]
                        if (not replacement or PurePosixPath(replacement).is_absolute()
                                or '\\' in replacement or member.name in links):
                            raise ValueError('invalid replacement symlink')
                        resolved = (output.parent / replacement).resolve()
                        if not resolved.is_relative_to(target.resolve()):
                            raise ValueError('replacement symlink escapes package directory')
                        links[member.name] = (output, replacement, resolved)
                    else:
                        raise ValueError('archive links and special files are forbidden')
            if set(links) != set(replacements):
                raise ValueError('archive is missing a declared symlink')
            for output, replacement, resolved in links.values():
                if not resolved.is_file() or resolved.is_symlink():
                    raise ValueError('replacement symlink must target an extracted regular file')
                output.parent.mkdir(parents=True, exist_ok=True)
                output.symlink_to(replacement)
            if entry.get('destination') == 'orca':
                write_manifest(target, entry, digest_hex)
        elif entry['format'] == 'deb-renderer':
            extract_deb_renderer(payload, target)
            write_manifest(target, entry, digest_hex)
        else:
            raise ValueError('unsupported artifact format')


def write_manifest(root, entry, source_sha256):
    """Record extracted regular files for deterministic offline rechecking."""
    # ``orca-web`` is unpacked after the server tarball and lives below the
    # server package. Keep that separately hashed manifest out of the server
    # manifest so adding the renderer does not make the server digest stale.
    excluded_prefix = 'out/web/' if entry.get('destination') == 'orca' else None
    files = []
    for path in sorted(root.rglob('*')):
        if path.is_symlink():
            raise ValueError('Orca package contains an unexpected symlink')
        if path.is_file() and path.name != '.orca-content-manifest.json':
            relative_path = path.relative_to(root).as_posix()
            if excluded_prefix and relative_path.startswith(excluded_prefix):
                continue
            with path.open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            files.append({'path': relative_path,
                          'bytes': path.stat().st_size, 'sha256': digest})
    manifest = {'sourceSha256': source_sha256, 'sourceBytes': entry['bytes'], 'files': files}
    (root / '.orca-content-manifest.json').write_text(
        json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(',', ':')) + '\n',
        encoding='utf-8')


def read_ar_members(payload):
    if payload.read(8) != b'!<arch>\n':
        raise ValueError('deb is not an ar archive')
    members = {}
    while True:
        header = payload.read(60)
        if not header:
            return members
        if len(header) != 60 or header[58:60] != b'`\n':
            raise ValueError('invalid deb ar member header')
        name = header[:16].decode('ascii').strip().rstrip('/')
        try:
            size = int(header[48:58].decode('ascii').strip())
        except ValueError as error:
            raise ValueError('invalid deb ar member size') from error
        data = payload.read(size)
        if len(data) != size:
            raise ValueError('truncated deb ar member')
        if size & 1:
            if len(payload.read(1)) != 1:
                raise ValueError('truncated deb ar padding')
        members[name] = data


def extract_deb_renderer(payload, target):
    """Extract only app.asar.unpacked/out/renderer from the desktop .deb."""
    members = read_ar_members(payload)
    data = members.get('data.tar.xz')
    if data is None:
        raise ValueError('deb has no data.tar.xz member')
    prefix = './opt/Orca/resources/app.asar.unpacked/out/renderer/'
    found = 0
    with tarfile.open(fileobj=lzma.LZMAFile(io.BytesIO(data)), mode='r:*') as archive:
        for member in archive:
            if member.name == prefix[:-1]:
                continue
            if not member.name.startswith(prefix):
                continue
            rel = member.name[len(prefix):]
            if not rel or '..' in PurePosixPath(rel).parts or PurePosixPath(rel).is_absolute():
                raise ValueError('invalid renderer path')
            output = target / rel
            if member.isdir():
                output.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                output.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, output.open('xb') as stream:
                    shutil.copyfileobj(source, stream)
                output.chmod(0o755 if member.mode & 0o111 else 0o644)
                found += 1
            else:
                raise ValueError('renderer archive contains links or special files')
    if found == 0 or not (target / 'web-index.html').is_file():
        raise ValueError('deb renderer does not contain web-index.html')


def verify_manifest(root, entry):
    manifest_path = root / '.orca-content-manifest.json'
    if not manifest_path.is_file():
        raise ValueError(f'Orca extracted content manifest is missing: {manifest_path}')
    manifest_bytes = manifest_path.read_bytes()
    if hashlib.sha256(manifest_bytes).hexdigest() != entry.get('manifestSha256'):
        raise ValueError(f'Orca manifest SHA-256 mismatch: {manifest_path}')
    try:
        manifest = json.loads(manifest_bytes)
    except (OSError, ValueError) as error:
        raise ValueError(f'Invalid Orca extracted content manifest: {manifest_path}') from error
    if manifest.get('sourceSha256') != entry['sha256'] or manifest.get('sourceBytes') != entry['bytes']:
        raise ValueError(f'Orca extracted content does not match lock: {root}')
    expected = {item['path']: item for item in manifest.get('files', [])}
    excluded_prefix = 'out/web/' if entry.get('destination') == 'orca' else None
    actual = {}
    for path in root.rglob('*'):
        if path.is_symlink():
            raise ValueError(f'Orca extracted content contains symlink: {path}')
        if path.is_file() and path.name != manifest_path.name:
            relative_path = path.relative_to(root).as_posix()
            if excluded_prefix and relative_path.startswith(excluded_prefix):
                continue
            with path.open('rb') as stream:
                actual[relative_path] = {
                    'path': relative_path,
                    'bytes': path.stat().st_size,
                    'sha256': hashlib.file_digest(stream, 'sha256').hexdigest()}
    if actual != expected:
        raise ValueError(f'Orca extracted content was replaced or damaged: {root}')


def verify_orca(lock, directory):
    entries = {entry['destination']: entry for entry in json.loads(lock.read_text())['artifacts']}
    for name, relative_path in (('orca', 'orca'), ('orca-web', 'orca/out/web')):
        entry = entries.get(name)
        if not entry:
            raise ValueError(f'lock is missing {name}')
        verify_manifest(directory / relative_path, entry)
    return True


def verify_bridge(lock, directory):
    """Require the downloaded bridge bytes to match the pinned file digest."""
    entries = [entry for entry in json.loads(lock.read_text())['artifacts']
               if entry['destination'] == 'cc-connect']
    if (len(entries) != 1 or entries[0]['format'] != 'file' or not entries[0]['version']
            or not re.fullmatch(r'[0-9a-f]{64}', entries[0]['sha256'])):
        raise ValueError('lock must pin one cc-connect file with version and SHA-256')
    source = directory / 'cc-connect'
    if not source.is_file():
        raise ValueError(f'Missing bridge binary: {source}; run download-inputs.py to prepare the package directory')
    with source.open('rb') as payload:
        digest = hashlib.file_digest(payload, 'sha256').hexdigest()
    if digest != entries[0]['sha256']:
        raise ValueError(f'cc-connect SHA-256 mismatch: {source}')
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('lock', type=Path)
    parser.add_argument('destination', type=Path, help='new package directory')
    parser.add_argument('--verify-bridge', action='store_true', help='verify cc-connect in an existing download directory')
    parser.add_argument('--verify-orca', action='store_true', help='verify extracted Orca files in an existing package directory')
    args = parser.parse_args()
    if args.verify_bridge:
        verify_bridge(args.lock, args.destination)
        return
    if args.verify_orca:
        verify_orca(args.lock, args.destination)
        return
    entries = json.loads(args.lock.read_text())['artifacts']
    expected = {'aionui-web', 'cc-connect', 'orca', 'orca-web', 'officecli', 'codex', 'codex-code-mode-host', 'claude', 'lark-skills.tar.gz', 'meegle-skills.tar.gz'}
    if {entry['destination'] for entry in entries} != expected or len(entries) != len(expected):
        raise ValueError('lock must pin each required build input exactly once')
    if args.destination.exists():
        raise ValueError('package directory already exists')
    args.destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.destination.parent) as staging:
        for entry in entries:
            download(entry, Path(staging))
        Path(staging).rename(args.destination)


if __name__ == '__main__':
    main()

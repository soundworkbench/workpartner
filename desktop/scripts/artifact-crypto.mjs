import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, appendFile, link, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

// Version 1: magic (8), salt (16), IV (12), ciphertext, GCM tag (16).
// Fixed scrypt parameters are part of this version's wire format.
const MAGIC = Buffer.from('WPDENC01');
const HEADER_SIZE = 36;
const TAG_SIZE = 16;
const deriveKey = (passphrase, salt) => scryptSync(passphrase, salt, 32,
  { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export async function transformArtifact(mode, input, output, passphrase = process.env.DESKTOP_ARTIFACT_PASSPHRASE) {
  if (!['encrypt', 'decrypt'].includes(mode) || !passphrase) throw new Error('Mode and passphrase are required');
  if (resolve(input) === resolve(output)) throw new Error('Input and output must differ');
  try { await access(output); throw new Error('Output already exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = await mkdtemp(join(dirname(resolve(output)), '.artifact-'));
  const pending = join(temp, 'pending');
  try {
    if (mode === 'encrypt') {
      const salt = randomBytes(16), iv = randomBytes(12);
      const header = Buffer.concat([MAGIC, salt, iv]);
      const cipher = createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
      cipher.setAAD(header);
      const file = await open(pending, 'wx', 0o600);
      try { await file.writeFile(header); } finally { await file.close(); }
      await pipeline(createReadStream(input), cipher, createWriteStream(pending, { flags: 'a' }));
      await appendFile(pending, cipher.getAuthTag());
    } else {
      const size = (await stat(input)).size;
      if (size < HEADER_SIZE + TAG_SIZE) throw new Error('Invalid encrypted artifact');
      const header = Buffer.alloc(HEADER_SIZE), tag = Buffer.alloc(TAG_SIZE);
      const file = await open(input, 'r');
      try {
        await file.read(header, 0, HEADER_SIZE, 0);
        await file.read(tag, 0, TAG_SIZE, size - TAG_SIZE);
      } finally { await file.close(); }
      if (!header.subarray(0, 8).equals(MAGIC)) throw new Error('Unsupported encrypted artifact');
      const cipher = createDecipheriv('aes-256-gcm', deriveKey(passphrase, header.subarray(8, 24)), header.subarray(24));
      cipher.setAAD(header);
      cipher.setAuthTag(tag);
      const source = size === HEADER_SIZE + TAG_SIZE ? Readable.from([])
        : createReadStream(input, { start: HEADER_SIZE, end: size - TAG_SIZE - 1 });
      await pipeline(source, cipher, createWriteStream(pending, { flags: 'wx', mode: 0o600 }));
    }
    // Decrypted data is only published once authentication has succeeded.
    // A hard link also rejects a destination created concurrently after the initial check.
    await link(pending, output);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 5) throw new Error('Invalid arguments');
    await transformArtifact(...process.argv.slice(2));
  } catch {
    console.error('Artifact operation failed; check arguments, passphrase and file integrity.');
    process.exitCode = 1;
  }
}

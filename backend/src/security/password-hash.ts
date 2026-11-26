import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

const parameters = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };
const profile = `$argon2id$v=19$m=${parameters.memory},t=${parameters.passes},p=${parameters.parallelism}$`;
const dummy = { salt: randomBytes(16), tag: randomBytes(32) };
let active = 0;

export class PasswordWorkBusy extends Error {}

async function derive(password: string, nonce: Buffer): Promise<Buffer> {
  if (active >= 2) throw new PasswordWorkBusy();
  const message = Buffer.from(password, 'utf8');
  active++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      argon2('argon2id', { ...parameters, message, nonce }, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
    });
  } finally {
    message.fill(0);
    active--;
  }
}

function base64(bytes: Buffer): string {
  return bytes.toString('base64').replace(/=+$/, '');
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const tag = await derive(password, salt);
  try {
    return `${profile}${base64(salt)}$${base64(tag)}`;
  } finally {
    tag.fill(0);
  }
}

function parseHash(hash: string | undefined) {
  if (!hash?.startsWith(profile)) return;
  const match = /^([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/.exec(hash.slice(profile.length));
  if (!match) return;
  const salt = Buffer.from(match[1], 'base64');
  const tag = Buffer.from(match[2], 'base64');
  if (base64(salt) === match[1] && base64(tag) === match[2] &&
      hash === `${profile}${match[1]}$${match[2]}`) return { salt, tag };
}

export async function verifyPassword(password: string, hash: string | undefined): Promise<boolean> {
  const parsed = parseHash(hash);
  const { salt, tag } = parsed ?? dummy;
  const candidate = await derive(password, salt);
  try {
    const matches = timingSafeEqual(candidate, tag);
    return parsed !== undefined && matches;
  } finally {
    candidate.fill(0);
    parsed?.tag.fill(0);
  }
}

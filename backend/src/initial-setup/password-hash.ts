import { argon2, randomBytes } from 'node:crypto';

const parameters = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };

export async function hashSetupPassword(password: string): Promise<string> {
  const nonce = randomBytes(16);
  const message = Buffer.from(password, 'utf8');
  try {
    const tag = await new Promise<Buffer>((resolve, reject) => {
      argon2('argon2id', { ...parameters, message, nonce }, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
    });
    const base64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
    return `$argon2id$v=19$m=${parameters.memory},t=${parameters.passes},p=${parameters.parallelism}$${base64(nonce)}$${base64(tag)}`;
  } finally {
    message.fill(0);
  }
}

import { InternalServerErrorException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { lstatSync, readdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface FileResponse extends ServerResponse {
  sendFile(
    file: string,
    options: { cacheControl: false; headers: Record<string, string> },
    callback: (error?: NodeJS.ErrnoException) => void,
  ): void;
}

const hashedAsset = /^[a-z0-9][a-z0-9_-]*-[a-z0-9_-]{8,}\.[a-z0-9]+$/i;

export function registerFrontendStatic(
  app: INestApplication,
  root = fileURLToPath(new URL('../frontend/', import.meta.url)),
): void {
  const files = new Map<string, { file: string; cache: string }>();
  const index = join(root, 'index.html');
  if (lstatSync(index, { throwIfNoEntry: false })?.isFile()) {
    files.set('/', { file: index, cache: 'no-cache' });
  }

  const assets = join(root, 'assets');
  if (lstatSync(assets, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(assets, { withFileTypes: true })) {
      if (entry.isFile() && hashedAsset.test(entry.name)) {
        files.set(`/assets/${entry.name}`, {
          file: join(assets, entry.name),
          cache: 'public, max-age=31536000, immutable',
        });
      }
    }
  }

  app.getHttpAdapter().use((request: IncomingMessage, response: FileResponse, next: (error?: Error) => void) => {
    const resource = (request.method === 'GET' || request.method === 'HEAD')
      ? files.get(request.url?.split('?', 1)[0] ?? '')
      : undefined;
    if (!resource) return next();

    response.sendFile(resource.file, {
      cacheControl: false,
      headers: { 'Cache-Control': resource.cache },
    }, (error) => {
      if (!error) return;
      if (response.headersSent) return response.destroy();
      if (error.code === 'ENOENT') return next();
      next(new InternalServerErrorException('Frontend resource unavailable'));
    });
  });
}

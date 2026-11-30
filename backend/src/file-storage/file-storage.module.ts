import { Inject, Module } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import { FileStorageClient } from './file-storage.client.js';

@Module({
  providers: [{ provide: FileStorageClient, useFactory: () => FileStorageClient.fromSecretFile() }],
  exports: [FileStorageClient],
})
export class FileStorageModule implements OnApplicationShutdown {
  constructor(@Inject(FileStorageClient) private readonly storage: FileStorageClient) {}

  onApplicationShutdown(): void {
    this.storage.close();
  }
}

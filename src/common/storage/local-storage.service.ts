import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { Inject, Injectable } from '@nestjs/common';

import { ENV_TOKEN } from '../../config/config.module';
import type { Env } from '../../config/env';

export type ImageExt = 'jpg' | 'png' | 'webp';
export type FileExt = ImageExt | 'pdf' | 'xml';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Tenant-scoped image storage on the local filesystem.
 *
 * Callers pass a `subdir` (e.g. `receipts`, `products`) and a `businessId`,
 * and get back a relative path that already contains both. Reading another
 * tenant's file would require forging a path — `resolveSafe` rejects those.
 */
@Injectable()
export class LocalStorageService {
  private readonly root: string;

  constructor(@Inject(ENV_TOKEN) env: Env) {
    this.root = resolve(env.UPLOADS_DIR);
  }

  /**
   * Identify the image from its magic bytes.
   *
   * The mimetype a client declares is attacker-controlled, so it is never
   * trusted: a `.jpg` upload carrying a PHP payload must be rejected here.
   */
  sniffExtension(buffer: Buffer): ImageExt | null {
    if (buffer.length < 12) return null;
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
    if (buffer.subarray(0, 8).equals(PNG_MAGIC)) return 'png';
    if (
      buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP'
    ) {
      return 'webp';
    }
    return null;
  }

  sniffFileExtension(buffer: Buffer): FileExt | null {
    const img = this.sniffExtension(buffer);
    if (img) return img;
    if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
    return null;
  }

  async save(
    subdir: string,
    businessId: string,
    buffer: Buffer,
    ext: FileExt,
  ): Promise<string> {
    const relativePath = `${subdir}/${businessId}/${randomBytes(12).toString('hex')}.${ext}`;
    const absolute = this.resolveSafe(relativePath);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, buffer);
    return relativePath;
  }

  // `async` so a rejected path surfaces as a rejected promise rather than a
  // synchronous throw — callers only ever await this.
  async read(relativePath: string): Promise<Buffer> {
    return readFile(this.resolveSafe(relativePath));
  }

  async remove(relativePath: string): Promise<void> {
    await rm(this.resolveSafe(relativePath), { force: true });
  }

  /** Remove every `<subdir>/<businessId>` folder (business deletion). Missing folders are fine. */
  async removeBusinessFiles(businessId: string): Promise<void> {
    if (!/^[\w-]+$/.test(businessId)) throw new Error('Invalid business id');
    const subdirs = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      subdirs
        .filter((d) => d.isDirectory())
        .map((d) => rm(join(this.root, d.name, businessId), { recursive: true, force: true })),
    );
  }

  /** Reject any path that escapes the uploads root. */
  private resolveSafe(relativePath: string): string {
    if (isAbsolute(relativePath)) {
      throw new Error(`Refusing path outside uploads root: ${relativePath}`);
    }
    const absolute = resolve(join(this.root, relativePath));
    const rel = relative(this.root, absolute);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing path outside uploads root: ${relativePath}`);
    }
    return absolute;
  }
}

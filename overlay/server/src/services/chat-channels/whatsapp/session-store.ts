import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { BufferJSON } from "baileys";

/** One writer is required: the native endpoint receiver lease owns this file. */
export class EncryptedSessionStore {
  private readonly key: Buffer;
  private readonly path: string;
  private readonly aad: Buffer;
  private pending: Promise<void> = Promise.resolve();
  constructor(private directory: string, companyId: string, endpointId: string, key: string) {
    if (![companyId, endpointId].every(id => /^[a-f0-9-]{36}$/i.test(id))) throw new Error("Invalid WhatsApp session scope");
    if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error("Invalid WhatsApp session key");
    this.key = Buffer.from(key, "hex");
    this.directory = join(directory, companyId, endpointId);
    this.path = join(this.directory, "session.enc");
    this.aad = Buffer.from(`paperclip-whatsapp:v1:${companyId}:${endpointId}`);
  }
  async load<T>(): Promise<T | null> {
    let data: Buffer;
    try { data = await readFile(this.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    if (data.length < 29 || data.length > 32 * 1024 * 1024 || data[0] !== 1) throw new Error("Invalid WhatsApp session file");
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(1, 13));
    decipher.setAAD(this.aad);
    decipher.setAuthTag(data.subarray(13, 29));
    const plain = Buffer.concat([decipher.update(data.subarray(29)), decipher.final()]);
    return JSON.parse(plain.toString("utf8"), BufferJSON.reviver) as T;
  }
  save(value: unknown): Promise<void> {
    // Snapshot before queueing: callers may mutate the live auth state again.
    const plain = Buffer.from(JSON.stringify(value, BufferJSON.replacer));
    if (plain.length > 32 * 1024 * 1024) return Promise.reject(new Error("WhatsApp session exceeds storage limit"));
    const task = this.pending.then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key, iv);
      cipher.setAAD(this.aad);
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      const data = Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), encrypted]);
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
        await handle.close();
        await rename(temporary, this.path);
      } finally {
        await handle.close().catch(() => undefined);
        await unlink(temporary).catch(() => undefined);
      }
    });
    // Failed writes poison the queue; never continue using unsaved session keys.
    this.pending = task;
    return task;
  }
  async flush() { await this.pending; }
}

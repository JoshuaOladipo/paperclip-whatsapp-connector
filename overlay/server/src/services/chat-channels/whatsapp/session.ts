import makeWASocket, { DisconnectReason, initAuthCreds, proto, jidNormalizedUser, type AuthenticationCreds, type AuthenticationState, type WAMessage, type WASocket } from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import { EncryptedSessionStore } from "./session-store.js";

export function parseAllowFrom(value: string): Set<string> {
  const ids = value.split(/[\s,]+/).filter(Boolean).map(id => id.replace(/^\+/, "").replace(/@s\.whatsapp\.net$/, ""));
  if (!ids.length || ids.length > 100 || ids.some(id => !/^[1-9][0-9]{6,14}$/.test(id))) throw new Error("Enter 1–100 full international phone numbers, separated by commas");
  return new Set(ids.map(id => `${id}@s.whatsapp.net`));
}
export interface DirectText { id: string; jid: string; text: string; timestamp: number }
export function directText(message: WAMessage, allowFrom: Set<string>): DirectText | null {
  const remote = message.key.remoteJid;
  if (!remote || message.key.fromMe || message.key.participant || (!remote.endsWith("@s.whatsapp.net") && !remote.endsWith("@lid"))) return null;
  // LID-to-phone association is supplied by the authenticated Baileys envelope.
  const alternate = message.key.remoteJidAlt;
  const jid = jidNormalizedUser(remote.endsWith("@lid") ? alternate ?? "" : remote);
  if (!allowFrom.has(jid) || !message.key.id) return null;
  const text = message.message?.conversation ?? message.message?.extendedTextMessage?.text;
  if (typeof text !== "string" || !text.trim() || text.length > 60_000) return null;
  const timestamp = Number(message.messageTimestamp ?? 0) * 1000;
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return { id: message.key.id, jid, text, timestamp };
}
export type PairingStatus = { state: "starting" | "pairing" | "connected" | "reconnecting" | "disconnected" | "attention"; qrDataUrl?: string; qrExpiresAt?: number; account?: string; error?: string };
interface SavedSession { creds: AuthenticationCreds; keys: Record<string, Record<string, unknown>>; account?: string }
export interface SessionOptions {
  store: EncryptedSessionStore;
  allowFrom: Set<string>;
  assertOwned(): Promise<void>;
  onMessage(message: DirectText): Promise<void>;
  socketFactory?: typeof makeWASocket;
}
export class WhatsAppSession {
  private saved!: SavedSession;
  private socket?: WASocket;
  private stopped = false;
  private generation = 0;
  private attempt = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private events: Promise<void> = Promise.resolve();
  private current: PairingStatus = { state: "starting" };
  constructor(private options: SessionOptions) {}
  status(): PairingStatus {
    if (this.current.qrExpiresAt && this.current.qrExpiresAt <= Date.now()) return { state: "pairing" };
    return { ...this.current };
  }
  async start() {
    if (this.stopped || this.socket) throw new Error("WhatsApp session already started or retired");
    await this.options.assertOwned();
    this.saved = await this.options.store.load<SavedSession>() ?? { creds: initAuthCreds(), keys: {} };
    await this.connect();
  }
  private enqueue(work: () => Promise<void>) {
    this.events = this.events.then(work).catch(async () => {
      this.current = { state: "attention", error: "WhatsApp session needs reconnecting. Check server storage and connection ownership." };
      this.stopped = true;
      if (this.retry) clearTimeout(this.retry);
      this.generation++;
      this.socket?.end(undefined);
    });
  }
  private async connect() {
    if (this.stopped) return;
    await this.options.assertOwned();
    const generation = ++this.generation;
    const auth: AuthenticationState = {
      creds: this.saved.creds,
      keys: {
        get: async (type, ids) => {
          const values: Record<string, any> = {};
          for (const id of ids) {
            let value = this.saved.keys[type]?.[id];
            if (type === "app-state-sync-key" && value) value = proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>);
            if (value) values[id] = value;
          }
          return values;
        },
        set: async data => {
          await this.options.assertOwned();
          if (this.stopped || generation !== this.generation) throw new Error("WhatsApp session retired");
          for (const [type, values] of Object.entries(data)) {
            const bucket = this.saved.keys[type] ??= {};
            for (const [id, value] of Object.entries(values ?? {})) {
              if (value === null) delete bucket[id]; else bucket[id] = value;
            }
          }
          await this.options.store.save(this.saved);
        },
      },
    };
    const socket = (this.options.socketFactory ?? makeWASocket)({ auth, logger: pino({ level: "silent" }), markOnlineOnConnect: false, syncFullHistory: false, shouldSyncHistoryMessage: () => false, getMessage: async () => undefined });
    this.socket = socket;
    socket.ev.on("creds.update", update => this.enqueue(async () => {
      if (this.stopped || generation !== this.generation) return;
      await this.options.assertOwned();
      Object.assign(this.saved.creds, update);
      await this.options.store.save(this.saved);
    }));
    socket.ev.on("connection.update", update => this.enqueue(async () => {
      if (this.stopped || generation !== this.generation) return;
      await this.options.assertOwned();
      if (update.qr) this.current = { state: "pairing", qrDataUrl: await QRCode.toDataURL(update.qr, { width: 320, margin: 2 }), qrExpiresAt: Date.now() + 45_000 };
      if (update.connection === "open") {
        const account = jidNormalizedUser(socket.user?.id ?? "");
        if (!account || (this.saved.account && this.saved.account !== account)) {
          this.current = { state: "attention", error: "A different WhatsApp account was paired. Disconnect this connector and create a new one." };
          this.stopped = true; this.generation++; socket.end(undefined); return;
        }
        this.saved.account = account;
        await this.options.store.save(this.saved);
        this.attempt = 0;
        this.current = { state: "connected", account };
      }
      if (update.connection === "close") {
        this.socket = undefined;
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          this.saved.creds = initAuthCreds(); this.saved.keys = {};
          await this.options.store.save(this.saved);
          this.current = { state: "attention", error: "WhatsApp logged out. Reconnect and scan a new QR code." };
          this.stopped = true;
        } else if (++this.attempt > 8 || code === DisconnectReason.connectionReplaced) {
          this.current = { state: "attention", error: "WhatsApp disconnected. Use Reconnect to retry." };
          this.stopped = true;
        } else {
          this.current = { state: "reconnecting" };
          const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30_000, 1000 * 2 ** (this.attempt - 1));
          this.retry = setTimeout(() => this.enqueue(() => this.connect()), delay);
          this.retry.unref?.();
        }
      }
    }));
    socket.ev.on("messages.upsert", event => {
      if (event.type !== "notify") return;
      for (const raw of event.messages) {
        const message = directText(raw, this.options.allowFrom);
        if (message) this.enqueue(async () => {
          if (this.stopped || generation !== this.generation || this.current.state !== "connected") return;
          await this.options.assertOwned();
          await this.options.onMessage(message);
        });
      }
    });
  }
  async send(jid: string, text: string): Promise<string> {
    await this.options.assertOwned();
    if (this.stopped || this.current.state !== "connected" || !this.socket) throw new Error("WhatsApp is not connected");
    if (!this.options.allowFrom.has(jid)) throw new Error("WhatsApp recipient is not allowed");
    if (!text.trim() || text.length > 60_000) throw new Error("WhatsApp text must contain 1–60000 characters");
    const result = await this.socket.sendMessage(jid, { text });
    if (!result?.key.id) throw new Error("WhatsApp delivery receipt is unavailable");
    return result.key.id;
  }
  async stop() {
    this.stopped = true; this.generation++;
    if (this.retry) clearTimeout(this.retry);
    this.socket?.end(undefined); this.socket = undefined;
    await this.events;
    await this.options.store.flush();
    this.current = { state: "disconnected" };
  }
}

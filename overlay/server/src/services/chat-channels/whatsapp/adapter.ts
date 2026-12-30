import { Message, parseMarkdown, stringifyMarkdown, type Adapter, type AdapterPostableMessage, type ChatInstance, type FormattedContent } from "chat";
import { resolvePaperclipInstanceRoot } from "../../../home-paths.js";
import { join } from "node:path";
import { EncryptedSessionStore } from "./session-store.js";
import { WhatsAppSession, parseAllowFrom, type DirectText } from "./session.js";

export interface WhatsAppAdapterOptions {
  companyId: string; endpointId: string; userName: string;
  credentials: { sessionKey: string; sessionId: string; allowFrom: string };
  owned: boolean;
  assertOwned(): Promise<void>;
}
export class WhatsAppChatAdapter implements Adapter<string, DirectText> {
  readonly name = "whatsapp";
  readonly lockScope = "channel" as const;
  readonly userName: string;
  private session?: WhatsAppSession;
  private chat?: ChatInstance;
  private readonly allowed: Set<string>;
  constructor(private options: WhatsAppAdapterOptions) {
    this.userName = options.userName;
    this.allowed = parseAllowFrom(options.credentials.allowFrom);
  }
  async initialize(chat: ChatInstance) {
    this.chat = chat;
    if (!this.options.owned) return;
    const root = process.env.PAPERCLIP_WHATSAPP_DATA_DIR ?? join(resolvePaperclipInstanceRoot(), "chat-sessions", "whatsapp");
    this.session = new WhatsAppSession({
      store: new EncryptedSessionStore(root, this.options.companyId, this.options.endpointId, this.options.credentials.sessionKey),
      allowFrom: this.allowed, assertOwned: this.options.assertOwned,
      onMessage: async raw => {
        const message = this.parseMessage(raw);
        await this.chat!.processMessage(this, message.threadId, message);
      },
    });
    await this.session.start();
  }
  pairingStatus() {
    if (!this.session) throw new Error("WhatsApp session is owned by another server");
    return this.session.status();
  }
  async disconnect() { await this.session?.stop(); }
  encodeThreadId(jid: string) {
    if (!this.allowed.has(jid)) throw new Error("WhatsApp sender is not allowed");
    return `whatsapp:${this.options.endpointId}:${jid}`;
  }
  decodeThreadId(id: string) {
    const prefix = `whatsapp:${this.options.endpointId}:`;
    if (!id.startsWith(prefix)) throw new Error("Wrong WhatsApp endpoint");
    const jid = id.slice(prefix.length);
    if (!this.allowed.has(jid)) throw new Error("WhatsApp sender is not allowed");
    return jid;
  }
  channelIdFromThreadId(id: string) { this.decodeThreadId(id); return id; }
  isDM(id: string) { this.decodeThreadId(id); return true; }
  parseMessage(raw: DirectText) {
    return new Message({ id: raw.id, threadId: this.encodeThreadId(raw.jid), text: raw.text,
      formatted: parseMarkdown(raw.text), raw, attachments: [],
      author: { userId: raw.jid, userName: raw.jid, fullName: raw.jid, isBot: false, isMe: false },
      metadata: { dateSent: new Date(raw.timestamp), edited: false } });
  }
  async fetchThread(id: string) { this.decodeThreadId(id); return { id, channelId: id, isDM: true, metadata: {} }; }
  async fetchChannelInfo(id: string) { return { id, name: this.decodeThreadId(id), isDM: true, metadata: {} }; }
  async fetchMessages(id: string) { this.decodeThreadId(id); return { messages: [] }; }
  renderFormatted(content: FormattedContent) { return stringifyMarkdown(content); }
  async postMessage(id: string, message: AdapterPostableMessage) {
    const jid = this.decodeThreadId(id);
    if (!this.session) throw new Error("WhatsApp receiver ownership is required to publish");
    if (typeof message !== "string" && "files" in message && message.files?.length) throw new Error("WhatsApp attachments are not supported");
    const text = typeof message === "string" ? message : "markdown" in message ? message.markdown : "raw" in message ? message.raw : "ast" in message ? stringifyMarkdown(message.ast) : "fallbackText" in message ? message.fallbackText ?? "" : "";
    const messageId = await this.session.send(jid, text);
    return { id: messageId, threadId: id, raw: { id: messageId, jid, text, timestamp: Date.now() } };
  }
  async startTyping() {}
  async addReaction() {}
  async removeReaction() {}
  async editMessage(): Promise<never> { throw new Error("WhatsApp message editing is not supported"); }
  async deleteMessage(): Promise<never> { throw new Error("WhatsApp message deletion is not supported"); }
  async handleWebhook(): Promise<Response> { return new Response("WhatsApp uses its managed session", { status: 405 }); }
}

import { contactIdentity, type ContactFields } from "./wire";
import { normalizeJid } from "./store/jid";
import { MediaDownloadError, type MediaRef, type MediaTarget, type Receive, type Transport, type TransportEvent, type WireMessage } from "./transport";

export class FakeTransport implements Transport {
  private receive?: Receive;
  pressure: boolean[] = [];
  pauseInput(paused: boolean) { this.pressure.push(paused); }
  connections = 0;
  closed = 0;
  logouts = 0;
  failLogout = false;
  reads: string[] = [];
  typing: boolean[] = [];
  sent: { jid: string; text: string; messageId: string }[] = [];

  constructor(private readonly autoOpen = false) {}

  async connect(receive: Receive) {
    this.connections++;
    this.receive = receive;
    if (this.autoOpen) void this.emit({ type: "open" }).catch(() => {});
  }

  private readonly mappings = new Map<string, string>();
  async getPNForLID(lid: string) {
    return this.mappings.get(normalizeJid(lid)) ?? null;
  }

  // history.js guarda los pares antes del evento. En 7.2.2 el búfer
  // entrega los contactos, pero descarta el arreglo lidPnMappings.
  async emitHistory({ messages = [], contacts = [], conversations = [], lidPnMappings = [] }: {
    messages?: WireMessage[]; contacts?: ContactFields[]; lidPnMappings?: { lid: string; pn: string }[];
    conversations?: { id: string; pnJid?: string; lidJid?: string; name?: string }[];
  }) {
    const rows = conversations.map(({ id, name, lidJid, pnJid }) => {
      if (id.endsWith("@lid") && pnJid) this.remember(id, pnJid);
      if (id.endsWith("@s.whatsapp.net") && lidJid) this.remember(lidJid, id);
      return { id, name, lid: lidJid, phoneNumber: pnJid };
    });
    for (const { lid, pn } of lidPnMappings) this.remember(lid, pn);
    await this.emit({ type: "history", messages, identities: [...rows, ...contacts].flatMap(contactIdentity) });
  }

  private remember(lid: string, pn: string) {
    this.mappings.set(normalizeJid(lid), normalizeJid(pn).replace("@", ":0@"));
  }

  async emit(event: TransportEvent) {
    if (!this.receive) throw new Error("WA_FAKE_NOT_CONNECTED");
    if (event.type === "identity" && event.identity.jid.endsWith("@lid") && event.identity.altJid?.endsWith("@s.whatsapp.net"))
      this.remember(event.identity.jid, event.identity.altJid);
    await this.receive(event);
  }

  async sendText(jid: string, text: string, messageId: string) {
    this.sent.push({ jid, text, messageId });
  }

  async markRead(_jid: string, messageId: string) { this.reads.push(messageId); }

  async setTyping(_jid: string, on: boolean) {
    this.typing.push(on);
  }

  async logout() { this.logouts++; if (this.failLogout) throw new Error("WA_FAKE_LOGOUT"); }
  async close() { this.closed++; }

  // Adjuntos por directPath. Una entrada "gone" simula un archivo caducado en
  // WhatsApp; "fail" un error transitorio. reuploads guarda las resubidas pedidas.
  media = new Map<string, Buffer | "gone" | "fail">();
  downloads: string[] = [];
  reuploads: MediaTarget[] = [];
  /** directPath nuevo tras la resubida; undefined simula que el teléfono no lo tiene. */
  reuploadTo?: string;
  /** Una descarga pendiente hasta que la prueba la libere. */
  hold?: Promise<void>;

  async downloadMedia(ref: MediaRef, { maxBytes, signal }: { maxBytes: number; signal: AbortSignal }) {
    const path = ref.directPath ?? "";
    this.downloads.push(path);
    if (this.hold) await this.hold;
    signal.throwIfAborted();
    if (ref.fileLength && ref.fileLength > maxBytes) throw new MediaDownloadError("too_large");
    const data = this.media.get(path);
    if (data === "gone" || data === undefined) throw new MediaDownloadError("gone");
    if (data === "fail") throw new MediaDownloadError("failed");
    if (data.length > maxBytes) throw new MediaDownloadError("too_large");
    return data;
  }

  async reuploadMedia(target: MediaTarget, ref: MediaRef) {
    this.reuploads.push(target);
    if (!this.reuploadTo) throw new MediaDownloadError("gone");
    return { ...ref, directPath: this.reuploadTo };
  }
}

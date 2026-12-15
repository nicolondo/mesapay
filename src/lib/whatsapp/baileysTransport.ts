import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { contactIdentity, messageId, safeMessage } from "./wire";
import {
  Browsers, BufferJSON, DEFAULT_CONNECTION_CONFIG, decryptMediaRetryData, downloadContentFromMessage, encryptMediaRetryRequest,
  fetchLatestWaWebVersion, getUrlFromDirectPath, initAuthCreds,
  makeCacheableSignalKeyStore, makeWASocket, normalizeMessageContent, proto, toNumber,
  type AuthenticationCreds, type BaileysEventMap, type BinaryNode, type Contact, type SignalKeyStore,
  type WAMessage, type WASocket, type WAVersion,
} from "baileys";
import * as auth from "./store/authKeys";
import { activeConnection } from "./store/connection";
import { individualJid, phoneFromJid } from "./store/jid";
import { MediaDownloadError, type MediaRef, type MediaTarget, type Receive, type Transport, type TransportEvent, type WireMessage } from "./transport";

// Pino recibe JIDs, claves y tramas enteras. Ni siquiera los errores se reenvían.
const silent = {
  level: "silent", child() { return this; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
};

let versionCache: { value: WAVersion; expires: number } | undefined;
async function webVersion() {
  if (versionCache && versionCache.expires > Date.now()) return versionCache.value;
  const result = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(5000) });
  const value = result.isLatest ? result.version : versionCache?.value ?? DEFAULT_CONNECTION_CONFIG.version;
  versionCache = { value, expires: Date.now() + (result.isLatest ? 6 * 3600_000 : 300_000) };
  return value;
}

const encode = (value: unknown) => JSON.stringify(value, BufferJSON.replacer);
function decode(value: string) {
  try { return JSON.parse(value, BufferJSON.reviver); }
  catch { throw new auth.AuthCorrupt("WA_AUTH_CORRUPT"); }
}

// Cola única por socket para creds y todos los tipos de claves. Serializar antes
// de encolar: Baileys sigue mutando los objetos mientras PostgreSQL confirma.
export async function databaseAuth(epoch: number, onFailure: (transient: boolean) => void = () => {}) {
  async function checked<T>(operation: () => T | Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (!(error instanceof Error && error.message === "WA_DISCONNECT_PENDING")) onFailure(!(error instanceof auth.AuthCorrupt));
      throw error;
    }
  }
  const saved = await checked(() => auth.get("creds", "me"));
  const creds: AuthenticationCreds = await checked(() => saved ? decode(saved) : initAuthCreds());
  let closed = false;
  let writes = Promise.resolve();
  function write(operation: () => void | Promise<void>) {
    if (closed) return Promise.reject(new Error("WA_AUTH_CLOSED"));
    const result = writes.then(() => checked(operation));
    writes = result.catch(() => {});
    return result;
  }
  function save() {
    const value = encode(creds);
    return write(() => auth.setMany([{ type: "creds", keyId: "me", value }], epoch));
  }
  if (!saved) await save();
  const store: SignalKeyStore = {
    async get(type, ids) {
      await writes;
      const rows = await auth.getMany(type, ids);
      return Object.fromEntries([...rows].map(([id, encoded]) => {
        const value = decode(encoded);
        return [id, type === "app-state-sync-key" ? proto.Message.AppStateSyncKeyData.fromObject(value) : value];
      }));
    },
    set(data) {
      return auth.setMany(Object.entries(data).flatMap(([type, entries]) =>
        Object.entries(entries).map(([keyId, value]) => ({ type, keyId, value: value == null ? null : encode(value) }))), epoch);
    },
    async *listIds(type) {
      await writes;
      yield* await checked(() => auth.listIds(type));
    },
    async *list(type) {
      await writes;
      const ids = await checked(() => auth.listIds(type));
      for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100);
        const items = await checked(() => store.get(type, part));
        for (const id of part) if (items[id] !== undefined) yield [id, items[id]] as const;
      }
    },
  };
  // Serializar ANTES de adquirir los candados internos de la caché. Un lote
  // pequeño podría adelantarse a otro anterior que toca más claves.
  const cached = makeCacheableSignalKeyStore(store, silent);
  const keys: SignalKeyStore = {
    ...cached,
    async get(type, ids) {
      await writes;
      return checked(() => cached.get(type, ids));
    },
    set(data) {
      const snapshot = decode(encode(data));
      return write(() => cached.set(snapshot));
    },
  };
  return {
    state: { creds, keys },
    save,
    finish() { closed = true; return writes; },
  };
}

const isIndividual = (jid?: string | null): jid is string => !!jid && /^\d+(?::\d+)?@(lid|s\.whatsapp\.net)$/.test(jid);

// Proyectar únicamente texto y metadatos. Sin binarios, claves de medios,
// fragmentos citados, actualizaciones de protocolo ni objetos protobuf en BD.
export function projectMessage(msg: WAMessage): WireMessage | undefined {
  const { remoteJid, remoteJidAlt, id, fromMe } = msg.key;
  const jid = individualJid(remoteJid);
  const body = normalizeMessageContent(msg.message);
  if (!jid || !body || !msg.messageTimestamp) return;
  if (body.protocolMessage && !body.protocolMessage.editedMessage) return;
  const media = body.imageMessage ?? body.videoMessage ?? body.documentMessage ?? body.audioMessage ?? body.stickerMessage;
  const kind = msg.message?.editedMessage || body.protocolMessage?.editedMessage ? "other" : body.imageMessage ? "image" : body.videoMessage ? "video" : body.documentMessage ? "document" :
    body.audioMessage ? "audio" : body.stickerMessage ? "sticker" : body.locationMessage ? "location" :
    body.reactionMessage || body.encReactionMessage ? "reaction" :
    body.conversation != null || body.extendedTextMessage ? "text" : "other";
  return safeMessage({
    jid, altJid: remoteJidAlt || undefined, messageId: id ?? "", fromMe: !!fromMe, kind,
    timestampMs: toNumber(msg.messageTimestamp) * 1000,
    pushName: !fromMe ? msg.verifiedBizName?.trim() || msg.pushName || undefined : undefined,
    nameSource: !fromMe && msg.verifiedBizName?.trim() ? "verified" : "push",
    text: kind === "other" ? undefined : body.conversation ?? body.extendedTextMessage?.text ?? body.imageMessage?.caption ??
      body.videoMessage?.caption ?? body.documentMessage?.caption ?? undefined,
    mediaMime: media?.mimetype ?? undefined,
    quotedWaId: (body.extendedTextMessage ?? media)?.contextInfo?.stanzaId ?? undefined,
    media: mediaRef(kind, body, remoteJid),
  });
}

// Lo necesario para descargar después una nota de voz, un audio o una imagen.
// Vídeo, documentos y stickers siguen siendo sólo una etiqueta.
const base64 = (value?: Uint8Array | null) => value?.length ? Buffer.from(value).toString("base64") : undefined;
export function mediaRef(kind: string, body: proto.IMessage, remoteJid?: string | null): MediaRef | undefined {
  const content = kind === "audio" ? body.audioMessage : kind === "image" ? body.imageMessage : undefined;
  if (!content || !remoteJid) return;
  const length = content.fileLength == null ? undefined : toNumber(content.fileLength);
  return {
    kind: kind as MediaRef["kind"], remoteJid, mediaKey: base64(content.mediaKey) ?? "",
    directPath: content.directPath ?? undefined, url: content.url ?? undefined,
    fileSha256: base64(content.fileSha256), fileEncSha256: base64(content.fileEncSha256),
    mimetype: content.mimetype ?? "", fileLength: length,
    seconds: "seconds" in content && content.seconds != null ? content.seconds : undefined,
    ptt: "ptt" in content && content.ptt ? true : undefined,
  };
}

const mediaContent = (ref: MediaRef) => ({
  mediaKey: Buffer.from(ref.mediaKey, "base64"), directPath: ref.directPath, url: ref.url, mimetype: ref.mimetype,
  fileSha256: ref.fileSha256 ? Buffer.from(ref.fileSha256, "base64") : undefined,
  fileEncSha256: ref.fileEncSha256 ? Buffer.from(ref.fileEncSha256, "base64") : undefined,
});

// Boom de getHttpStream lleva el estado HTTP. 404/410: ya no está en el servidor.
function mediaError(error: unknown) {
  if (error instanceof MediaDownloadError) return error;
  const status = (error as { output?: { statusCode?: number } })?.output?.statusCode;
  return new MediaDownloadError(status === 404 || status === 410 ? "gone" : "failed");
}

// Reintento de descifrado solicitado por WhatsApp. Impedir que un id conocido
// recupere contenido de otro destinatario o de un chat ya excluido.
export async function outboundMessage(key: { id?: string | null; remoteJid?: string | null; fromMe?: boolean | null }) {
  if (!key.fromMe || !messageId(key.id)) return;
  const jid = individualJid(key.remoteJid);
  if (!jid) return;
  const chat = { storage: "full" as const, identityConflictAt: null, OR: [{ jid }, { pnJid: jid }, { lidJid: jid }] };
  const row = await db.waOutbox.findFirst({
    where: { chat, waMessageId: key.id, socketWriteAt: { not: null }, status: { in: ["sending", "sent", "uncertain"] } },
    select: { textEnc: true },
  }) ?? await db.waMessage.findFirst({
    where: { chat, waMessageId: key.id, fromMe: true, kind: "text" }, select: { textEnc: true },
  });
  if (row?.textEnc) return { conversation: decrypt(row.textEnc) };
}

export class BaileysTransport implements Transport {
  private socket?: WASocket;
  private session?: Awaited<ReturnType<typeof databaseAuth>>;
  private closed = false;
  private open = false;
  private mappings = new Set<Promise<void>>();
  constructor(private readonly epoch: number) {}

  async getPNForLID(lid: string) {
    if (this.closed || !this.socket) return null;
    return this.socket.signalRepository.lidMapping.getPNForLID(lid);
  }

  pauseInput(paused: boolean) {
    // Baileys 7.2.2 envuelve ws en WebSocketClient.socket y no expone
    // pause en AbstractSocketClient. Limitar la dependencia a este adaptador.
    const client = this.socket?.ws as unknown as { socket?: { pause(): void; resume(): void } } | undefined;
    if (paused) client?.socket?.pause();
    else client?.socket?.resume();
  }

  async connect(receive: Receive) {
    const version = await webVersion();
    if (this.closed) return;
    const session = this.session = await databaseAuth(this.epoch, transient => {
      if (!this.closed) void receive({ type: "auth_error", transient }).catch(() => {});
    });
    if (!await activeConnection(this.epoch)) throw new Error("WA_LEASE_LOST");
    if (this.closed) return;
    const socket = this.socket = makeWASocket({
      auth: session.state, version, logger: silent, getMessage: outboundMessage, browser: Browsers.macOS("Desktop"),
      markOnlineOnConnect: false, emitOwnEvents: false, qrTimeout: 20_000,
      syncFullHistory: true, shouldSyncHistoryMessage: () => true,
    });
    const emit = (event: TransportEvent) => {
      if (!this.closed) void receive(event).catch(() => { /* el worker gestiona el fallo */ });
    };
    socket.ev.on("creds.update", () => {
      if (!this.closed) void session.save().catch(() => {});
    });
    socket.ev.on("connection.update", ({ qr, connection, lastDisconnect }) => {
      if (qr) emit({ type: "qr", value: qr, expiresAt: new Date(Date.now() + 20_000) });
      if (connection === "open") {
        this.open = true;
        const me = socket.user;
        const phone = me?.id && isIndividual(me.id) ? phoneFromJid(me.id) ?? undefined : undefined;
        emit({ type: "open", phone, displayName: me?.name });
      }
      if (connection === "close") {
        // socket.js emite close antes de ev.destroy(). flush es síncrono.
        socket.ev.flush();
        this.open = false;
        const error = lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
        const code = error?.output?.statusCode ?? 408;
        if (code === 405) versionCache = undefined;
        const pairingExpired = code === 408 && !session.state.creds.me &&
          lastDisconnect?.error?.message === "QR refs attempts ended";
        emit({ type: "close", code, pairingExpired });
      }
    });
    socket.ev.on("lid-mapping.update", ({ lid, pn }) => emit({ type: "identity", identity: { jid: lid, altJid: pn } }));
    const contacts = (rows: Partial<Contact>[]) => {
      for (const identity of rows.flatMap(contactIdentity)) emit({ type: "identity", identity });
    };
    socket.ev.on("contacts.upsert", contacts);
    socket.ev.on("contacts.update", contacts);
    socket.ev.on("messaging-history.set", ({ messages, contacts, lidPnMappings }) => {
      const identities = (lidPnMappings ?? []).map(({ lid, pn }) => ({ jid: lid, altJid: pn }));
      emit({
        type: "history", identities: [...identities, ...contacts.flatMap(contactIdentity)],
        messages: messages.map(projectMessage).filter((msg): msg is WireMessage => !!msg),
      });
    });
    socket.ev.on("messages.upsert", ({ messages }) => {
      for (const raw of messages) {
        const protocol = normalizeMessageContent(raw.message)?.protocolMessage;
        if (!raw.key.fromMe && raw.key.remoteJid && protocol?.type === proto.Message.ProtocolMessage.Type.REVOKE &&
            messageId(protocol.key?.id)) {
          // messages.update no lleva la fecha del aviso (process-message.js:438).
          const timestampMs = protocol.timestampMs ? toNumber(protocol.timestampMs)
            : raw.messageTimestamp ? toNumber(raw.messageTimestamp) * 1000 : undefined;
          emit({ type: "revoke", jid: raw.key.remoteJid, messageId: protocol.key.id, timestampMs });
          continue;
        }
        const message = projectMessage(raw);
        if (!message) continue;
        if (message.altJid) emit({ type: "message", message });
        else {
          const mapping = socket.signalRepository.lidMapping;
          const alt = message.jid.endsWith("@lid") ? mapping.getPNForLID(message.jid)
            : mapping.getLIDForPN(message.jid, { useUSync: false });
          const pending = alt.catch(() => null).then(value => { void receive({
            type: "message", message: { ...message, altJid: value ?? undefined },
          }).catch(() => {}); });
          this.mappings.add(pending);
          void pending.finally(() => this.mappings.delete(pending));
        }
      }
    });
    // El evento sintético de sendMessage no confirma la entrega. El servidor
    // responde por esta trama incluso para texto individual (ver README).
    socket.ws.on("CB:ack,class:message", (node: BinaryNode) => {
      if (!messageId(node.attrs.id)) return;
      if (node.attrs.error === "463" || node.attrs.error === "479") {
        emit({ type: "rejected", messageId: node.attrs.id, code: node.attrs.error === "463" ? 463 : 479 });
        return;
      }
      if (node.attrs.id && !node.attrs.error && !(Array.isArray(node.content) && node.content.some(n => n.tag === "error"))) {
        emit({ type: "ack", messageId: node.attrs.id });
      }
    });
    socket.ev.on("messages.update", updates => {
      for (const { key, update } of updates) {
        if (!key.fromMe && key.remoteJid && messageId(key.id) && update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
          emit({ type: "revoke", jid: key.remoteJid, messageId: key.id });
        }
        if (key.fromMe && messageId(key.id) && update.status != null && update.status >= proto.WebMessageInfo.Status.SERVER_ACK) {
          emit({ type: "ack", messageId: key.id });
        }
      }
    });
  }

  async sendText(jid: string, text: string, messageId: string) {
    if (this.closed || !this.socket) throw new Error("WA_SOCKET_CLOSED");
    const result = await this.socket.sendMessage(jid, { text, linkPreview: null }, { messageId });
    if (result?.key.id !== messageId) throw new Error("WA_MESSAGE_ID_MISMATCH");
  }

  async markRead(jid: string, messageId: string) {
    await this.socket?.readMessages([{ remoteJid: jid, fromMe: false, id: messageId }]);
  }

  async setTyping(jid: string, on: boolean) {
    await this.socket?.sendPresenceUpdate(on ? "composing" : "paused", jid);
  }

  async logout() {
    if (!this.socket) return;
    if (this.session?.state.creds.me && !this.open) {
      await this.socket.waitForConnectionUpdate(async event => event.connection === "open", 10_000);
    }
    if (!await activeConnection(this.epoch)) throw new Error("WA_LEASE_LOST");
    await this.socket.logout();
  }

  // Sólo HTTP contra los servidores de WhatsApp: no necesita el socket abierto.
  // El MAC se comprueba al terminar el flujo; un tope corta la descarga.
  async downloadMedia(ref: MediaRef, { maxBytes, signal }: { maxBytes: number; signal: AbortSignal }) {
    if (ref.fileLength && ref.fileLength > maxBytes) throw new MediaDownloadError("too_large");
    const options = { options: { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) } };
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      const download = this.socket?.downloadContentFromMessage ?? downloadContentFromMessage;
      const stream = await download(mediaContent(ref), ref.kind, options);
      try {
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > maxBytes) throw new MediaDownloadError("too_large");
          chunks.push(chunk);
        }
      } finally { stream.destroy(); }
    } catch (error) {
      throw mediaError(error);
    }
    return Buffer.concat(chunks);
  }

  // Equivale a updateMediaMessage de Baileys 7.2.2, pero con plazo propio:
  // la versión de la biblioteca espera messages.media-update sin timeout y
  // deja el listener puesto hasta cerrar el socket. Aquí se retira siempre.
  async reuploadMedia(target: MediaTarget, ref: MediaRef, signal: AbortSignal) {
    const socket = this.socket;
    const me = this.session?.state.creds.me?.id;
    if (signal.aborted || this.closed || !socket || !this.open || !me) throw new MediaDownloadError("failed");
    const mediaKey = Buffer.from(ref.mediaKey, "base64");
    const key = { remoteJid: ref.remoteJid, id: target.messageId, fromMe: target.fromMe };
    const limit = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    if (limit.aborted) throw new MediaDownloadError("failed");
    let listener!: (updates: BaileysEventMap["messages.media-update"]) => void;
    let stop!: () => void;
    const answer = new Promise<string>((resolve, reject) => {
      stop = () => reject(new MediaDownloadError("failed"));
      if (limit.aborted) {
        stop();
        return;
      }
      limit.addEventListener("abort", stop, { once: true });
      listener = updates => {
        const update = updates.find(item => item.key.id === target.messageId);
        if (!update) return;
        try {
          if (update.error || !update.media) throw new MediaDownloadError("gone");
          const media = decryptMediaRetryData(update.media, mediaKey, target.messageId);
          if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS || !media.directPath) throw new MediaDownloadError("gone");
          resolve(media.directPath);
        } catch {
          reject(new MediaDownloadError("gone"));
        }
      };
      socket.ev.on("messages.media-update", listener);
    });
    answer.catch(() => {});
    try {
      await socket.sendNode(encryptMediaRetryRequest(key, mediaKey, me));
      const directPath = await answer;
      return { ...ref, directPath, url: getUrlFromDirectPath(directPath, socket.getMediaHost()) };
    } catch (error) {
      throw error instanceof MediaDownloadError ? error : new MediaDownloadError("failed");
    } finally {
      socket.ev.off("messages.media-update", listener);
      limit.removeEventListener("abort", stop);
    }
  }

  async close() {
    this.socket?.ev.flush();
    this.closed = true;
    try { await this.socket?.end(undefined); }
    finally { await Promise.all(this.mappings); await this.session?.finish(); }
  }
}

import type { Transport, Receive, TransportEvent } from "./transport";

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

  async emit(event: TransportEvent) {
    if (!this.receive) throw new Error("WA_FAKE_NOT_CONNECTED");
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
}

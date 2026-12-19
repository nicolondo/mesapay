import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { subscribeToStream } from "./useVisibleEventSource";

const sources: Source[] = [];
class Source extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = Source.CONNECTING;

  constructor(readonly url: string) {
    super();
    sources.push(this);
  }
  close() { this.readyState = Source.CLOSED; }
  fail(state = Source.CLOSED) {
    this.readyState = state;
    this.dispatchEvent(new Event("error"));
  }
  open() {
    this.readyState = Source.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  message() { this.dispatchEvent(new MessageEvent("message", {data:"order.updated"})); }
}

const cleanup = new Set<() => void>();

function listen(url = "/events") {
  const resume = vi.fn();
  const message = vi.fn();
  const error = vi.fn();
  const release = subscribeToStream(url, source => {
    source.addEventListener("message", message);
    source.addEventListener("error", error);
  }, resume);
  cleanup.add(release);
  return {resume, message, error, stop() { cleanup.delete(release); release(); }};
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", { visibilityState: "visible" });
});
afterEach(() => {
  cleanup.forEach(stop => stop());
  cleanup.clear();
  sources.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sustituye CLOSED sin navegar, reengancha al layout y a la vista una sola vez", () => {
  const layout = listen();
  const board = listen();
  sources[0].open();
  sources[0].fail();
  expect(layout.error).toHaveBeenCalledOnce();
  expect(board.error).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1000);
  expect(sources).toHaveLength(2);
  sources[1].open();
  sources[0].open(); // Eventos tardíos de la conexión reemplazada.
  sources[0].message();
  sources[0].fail();
  sources[1].message();
  vi.advanceTimersByTime(60000);
  expect(sources).toHaveLength(2);
  for (const sub of [layout,board]) {
    expect(sub.resume).toHaveBeenCalledTimes(2);
    expect(sub.message).toHaveBeenCalledOnce();
  }
  board.stop();
  sources[1].message();
  expect(board.message).toHaveBeenCalledOnce();
  expect(layout.message).toHaveBeenCalledTimes(2);
});

it("la navegación no hereda un canal muerto aunque falte el evento error", () => {
  const layout = listen();
  sources[0].close();
  const kitchen = listen();
  expect(sources).toHaveLength(2);
  sources[1].open();
  const late = listen();
  sources[1].message();
  for (const sub of [layout,kitchen,late]) {
    expect(sub.resume).toHaveBeenCalledOnce();
    expect(sub.message).toHaveBeenCalledOnce();
  }
  expect(sources).toHaveLength(2);
});

it("espacia las caídas repetidas, limita a 30 s y reinicia la espera tras abrir", () => {
  listen();
  for (const delay of [1,2,4,8,16,30,30]) {
    const count = sources.length;
    sources.at(-1)!.fail();
    vi.advanceTimersByTime(delay*1000-1);
    expect(sources).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(sources).toHaveLength(count+1);
  }
  sources.at(-1)!.open();
  sources.at(-1)!.fail();
  vi.advanceTimersByTime(1000);
  expect(sources).toHaveLength(9);
});

it("respeta la reconexión nativa pero acota tanto la primera apertura como CONNECTING persistente", () => {
  const board = listen();
  vi.advanceTimersByTime(12000);
  expect(sources[0].readyState).toBe(Source.CLOSED);
  vi.advanceTimersByTime(1000);
  sources[1].open();
  sources[1].fail(Source.CONNECTING);
  vi.advanceTimersByTime(3500);
  sources[1].open();
  vi.advanceTimersByTime(60000);
  expect(sources).toHaveLength(2);
  expect(board.resume).toHaveBeenCalledTimes(2);
  sources[1].fail(Source.CONNECTING);
  vi.advanceTimersByTime(6000);
  sources[1].fail(Source.CONNECTING);
  vi.advanceTimersByTime(7000);
  expect(sources[1].readyState).toBe(Source.CLOSED);
  expect(sources).toHaveLength(3);
});

it("online adelanta la recuperación, sin duplicar canales abiertos ni quedar temporizadores tras la última baja", () => {
  const layout = listen();
  const board = listen();
  sources[0].fail();
  board.stop();
  window.dispatchEvent(new Event("online"));
  expect(sources).toHaveLength(2);
  sources[1].open();
  window.dispatchEvent(new Event("online"));
  vi.advanceTimersByTime(60000);
  expect(sources).toHaveLength(2);
  sources[1].fail();
  layout.stop();
  window.dispatchEvent(new Event("online"));
  expect(vi.getTimerCount()).toBe(0);
  expect(sources).toHaveLength(2);
  const another = listen();
  another.stop();
  expect(sources[2].readyState).toBe(Source.CLOSED);
  expect(vi.getTimerCount()).toBe(0);
});

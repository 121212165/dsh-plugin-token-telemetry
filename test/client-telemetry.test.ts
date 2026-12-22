/**
 * Behavioral regression tests for the browser-half sample store in lib/client.js.
 * These drive the registered React components with a tiny deterministic hook
 * shim and a fake SessionEventSource that emits the same replace/append/
 * settle-assistant deltas as dsh's MutableSessionEventSource.
 * @module test/client-telemetry
 */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = join(fileURLToPath(import.meta.url), '..');

function loadClient() {
  type Hooks = { value?: unknown; deps?: unknown[]; cleanup?: (() => void) | null; current?: unknown }[];
  const hooks: Hooks = [];
  let cursor = 0;
  const React = {
    createElement(type: unknown, props: unknown, ...children: unknown[]) {
      return { type, props: props || {}, children };
    },
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial };
      const set = (value: unknown) => {
        hooks[i]!.value = typeof value === 'function' ? (value as (v: unknown) => unknown)(hooks[i]!.value) : value;
      };
      return [hooks[i]!.value, set];
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++;
      const prev = hooks[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, j) => d !== prev.deps![j]);
      if (changed) {
        prev?.cleanup?.();
        hooks[i] = { deps, cleanup: fn() || null };
      }
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const i = cursor++;
      const prev = hooks[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, j) => d !== prev.deps![j]);
      if (changed) hooks[i] = { deps, value: fn() };
      return hooks[i]!.value;
    },
    useRef(value: unknown) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: value };
      return hooks[i];
    },
  };

  let loaded: { id: string; factory: (require: (id: string) => unknown) => { apply: (ctx: unknown) => void; inject: string[] } } | null = null;
  const sandbox = {
    window: {
      __ModuleLoader__: { load(module: never) { loaded = module; } },
      devicePixelRatio: 1,
    },
    console: { log: () => {}, warn: () => {} },
    require: (id: string) => {
      if (id === 'react') return React;
      throw new Error(`unexpected require: ${id}`);
    },
  };
  const code = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  assert.ok(loaded, 'client module loaded');
  const exports = loaded!.factory(sandbox.require);
  const registered: Record<string, unknown> = {};
  const ctx = {
    slots: {
      inject(_name: string, task: () => void) { task(); },
      register(meta: { id?: string }, component: unknown) { if (meta.id) registered[meta.id] = component; return meta; },
    },
    sessions: { binding: () => null },
  };
  exports.apply(ctx);
  return {
    TelemetryTail: registered['token-telemetry-tail'] as (props: unknown) => unknown,
    TelemetryView: registered['token-telemetry'] as (props: unknown) => unknown,
    getExports: () => exports,
    render(Component: (props: unknown) => unknown, props: unknown) {
      cursor = 0;
      return Component(props);
    },
  };
}

class FakeEventSource {
  entries: unknown[] = [];
  listeners = new Set<() => void>();
  revision = 0;
  snapshot = { entries: [] as unknown[], hasMore: false, revision: 0, change: { kind: 'replace', entries: [] as unknown[] } };
  getSnapshot() { return this.snapshot; }
  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private publish(change: Record<string, unknown>) {
    this.revision += 1;
    this.snapshot = { entries: this.entries.slice(), hasMore: false, revision: this.revision, change };
    for (const fn of this.listeners) fn();
  }
  append(entry: unknown) {
    this.entries.push(entry);
    this.publish({ kind: 'append', entries: [entry] });
  }
  replace(entries: unknown[]) {
    this.entries = entries.slice();
    this.publish({ kind: 'replace', entries: entries.slice() });
  }
  settleAssistant(attemptId: string, entry?: unknown) {
    this.entries = this.entries.filter((e) => {
      const x = e as { type?: string; event?: { data?: { attemptId?: string } } };
      return !(x.type === 'transient' && x.event?.data?.attemptId === attemptId);
    });
    if (entry) {
      const seq = (entry as { event?: { seq?: number } }).event?.seq ?? 0;
      const index = this.entries.findIndex((e) => ((e as { event?: { seq?: number } }).event?.seq ?? 0) > seq);
      if (index < 0) this.entries.push(entry); else this.entries.splice(index, 0, entry);
    }
    this.publish({ kind: 'settle-assistant', attemptId, ...(entry ? { entry } : {}) });
  }
}

function mountWithSession(source: FakeEventSource) {
  const client = loadClient();
  const bindings = new Map<string, unknown>();
  // Re-apply with a ctx that resolves the fake binding via closure over the module's CTX.
  const ctx = {
    slots: {
      inject(_name: string, task: () => void) { task(); },
      register(meta: { id?: string }, component: unknown) { bindings.set(meta.id ?? '', component); return meta; },
    },
    sessions: { binding: () => ({ eventSource: source }) },
  };
  client.getExports().apply(ctx);
  return {
    TelemetryTail: bindings.get('token-telemetry-tail') as (props: unknown) => unknown,
    TelemetryView: bindings.get('token-telemetry') as (props: unknown) => unknown,
    render: client.render,
  };
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const n = node as { children?: unknown[] };
  return (n.children || []).map(textOf).join('');
}

const transient = (attemptId: string, turn: number, step: number, time: number, text: string, kind = 'text-delta') => ({
  type: 'transient',
  event: {
    type: 'assistant/live-chunk',
    seq: time / 1000,
    time,
    data: { attemptId, turn, step, chunk: { type: kind, text } },
  },
});

const assistantMessage = (seq: number, turn: number, step: number, time: number, stream: unknown[], usage?: Record<string, unknown>) => ({
  type: 'event',
  event: {
    type: 'assistant/message',
    seq,
    time,
    data: { turn, step, usage, stream },
  },
});

const toolCall = (seq: number, time: number, callId: string, turn: number, step: number) => ({
  type: 'event',
  event: { type: 'tool/call', seq, time, data: { callId, turn, step } },
});

const toolResult = (seq: number, time: number, callId: string, turn: number, step: number) => ({
  type: 'event',
  event: { type: 'tool/result', seq, time, data: { message: { callId }, turn, step } },
});

test('streaming transient chunks are ingested once, not re-counted on every append', () => {
  const source = new FakeEventSource();
  const { TelemetryTail, render } = mountWithSession(source);
  render(TelemetryTail, { sessionId: 's-live', turn: 1 });
  source.append(transient('a1', 1, 1, 1000, '你好'));
  source.append(transient('a1', 1, 1, 1200, '世界'));
  const text = textOf(render(TelemetryTail, { sessionId: 's-live', turn: 1 }));
  assert.match(text, /4 输出/, `expected exactly two 2-token chunks = 4 out, got: ${text}`);
  assert.doesNotMatch(text, /6 输出/, `live chunks were double-counted: ${text}`);
});

test('tool/call + tool/result duration is counted once across later events and settlement', () => {
  const source = new FakeEventSource();
  const { TelemetryTail, render } = mountWithSession(source);
  render(TelemetryTail, { sessionId: 's-tool', turn: 1 });
  source.append(toolCall(1, 1000, 'c1', 1, 1));
  source.append(toolResult(2, 3500, 'c1', 1, 1));
  source.append(assistantMessage(3, 1, 1, 4000, [], { outputTokens: 20, reasoningTokens: 0 }));
  source.append(toolCall(4, 5000, 'c2', 1, 1));
  const text = textOf(render(TelemetryTail, { sessionId: 's-tool', turn: 1 }));
  assert.match(text, /· 2\.5s/, `expected tool 2.5s counted once, got: ${text}`);
  assert.doesNotMatch(text, /· 5\.0s/, `tool duration was double-counted: ${text}`);
});

test('an abandoned attempt (settle-assistant without durable entry) drops its transient points', () => {
  const source = new FakeEventSource();
  const { TelemetryTail, render } = mountWithSession(source);
  render(TelemetryTail, { sessionId: 's-drop', turn: 1 });
  source.append(transient('a2', 1, 1, 1000, 'abcd'));
  assert.ok(render(TelemetryTail, { sessionId: 's-drop', turn: 1 }), 'live attempt renders before abandonment');
  source.settleAssistant('a2');
  assert.equal(render(TelemetryTail, { sessionId: 's-drop', turn: 1 }), null, 'abandoned attempt must not leave a phantom step');
});

test('reasoningTokens (subset of outputTokens) is not double-counted in per-turn totals', () => {
  const source = new FakeEventSource();
  const { TelemetryTail, render } = mountWithSession(source);
  render(TelemetryTail, { sessionId: 's-reason', turn: 1 });
  source.append(assistantMessage(1, 1, 1, 1000, [], { outputTokens: 500, reasoningTokens: 100 }));
  const text = textOf(render(TelemetryTail, { sessionId: 's-reason', turn: 1 }));
  assert.match(text, /100 思考 400 输出/, `expected 100 think + 400 non-reasoning out, got: ${text}`);
  assert.doesNotMatch(text, /500 输出/, `reasoning subset was added on top of outputTokens: ${text}`);
});
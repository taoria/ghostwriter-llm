import { requestUrl } from "obsidian";
import * as nodeHttps from "https";
import * as nodeHttp from "http";
import {
  GhostwriterSettings,
  MessageRole,
  generationProvider,
  generationModelId,
  parseCustomHeaders,
  DEFAULT_PROMPT_TEMPLATE,
  DEFAULT_COT_TEMPLATE,
  DEFAULT_COT_TRIGGER,
  DEFAULT_COT_TAG,
  DEFAULT_COMPLETION_TAG,
  normalizeTagName,
  normalizeTagList,
} from "./settings";

export interface CompletionParams {
  prefix: string;
  suffix: string;
  summary: string;
  title: string;
  /** Already-rendered global-hook blocks ([Global context: …] …). */
  hooks?: string;
  /** Short user requirement for this continuation (from the instruction hotkey). Injected at {extra}. */
  instruction?: string;
  /** Per-request override of the {max_words} value (one-shot, does not change the mode). */
  maxWords?: number;
}

export interface CacheUsage {
  promptTokens: number;
  hitTokens: number;
  missTokens: number;
}

export interface CompletionCallbacks {
  onThinkingDelta?: (delta: string) => void;
  onCompletionDelta: (delta: string) => void;
  /** Wrapper tags appeared after plain text was already streamed; receivers must clear what they accumulated. */
  onRestart?: () => void;
  onDone: (completion: string, thinking: string, cacheUsage?: CacheUsage) => void;
  onError: (err: Error) => void;
}

interface ChatMessage {
  role: MessageRole;
  content: string;
}

export function fillTemplate(
  template: string,
  vars: { summary: string; hooks: string; extra: string; prefix: string; suffix: string; maxWords: number; title: string }
): string {
  const safe = (s: string) => s ?? "";
  return template
    .replace(/\{summary\}/g, safe(vars.summary))
    .replace(/\{hooks\}/g, safe(vars.hooks))
    .replace(/\{extra\}/g, safe(vars.extra))
    .replace(/\{prefix\}/g, safe(vars.prefix))
    .replace(/\{suffix\}/g, safe(vars.suffix))
    .replace(/\{max_words\}/g, String(vars.maxWords))
    .replace(/\{title\}/g, safe(vars.title));
}

export function buildMessages(p: CompletionParams, settings: GhostwriterSettings): ChatMessage[] {
  const summary = p.summary?.trim() ?? "";
  const hooks = p.hooks?.trim() ?? "";
  const extra = settings.extraPrompt?.trim() ?? "";
  const title = p.title?.trim() ?? "";
  const maxWords = p.maxWords && p.maxWords > 0 ? Math.floor(p.maxWords) : settings.maxWords;
  const tags = tagSetFor(settings);
  const rawTpl = settings.promptTemplate && settings.promptTemplate.trim()
    ? settings.promptTemplate
    : DEFAULT_PROMPT_TEMPLATE;
  const tpl = applyTagAliases(rawTpl, tags);
  // Older custom templates have no {hooks} slot: fold the hook blocks into {summary}
  // so they are still sent instead of being silently dropped.
  const hasHooksSlot = tpl.includes("{hooks}");
  const summaryWithHooks = hooks && !hasHooksSlot
    ? [summary, hooks].filter(Boolean).join("\n\n")
    : summary;
  const promptContent = fillTemplate(tpl, {
    summary: summaryWithHooks,
    hooks,
    extra,
    prefix: p.prefix,
    suffix: p.suffix,
    maxWords,
    title,
  });

  const messages: ChatMessage[] = [];

  const systemContent = fillTemplate(applyTagAliases(settings.systemPrompt, tags), {
    summary: "",
    hooks: "",
    extra: "",
    prefix: "",
    suffix: "",
    maxWords,
    title,
  });
  if (systemContent.trim()) {
    messages.push({ role: "system", content: systemContent });
  }

  if (settings.cotEnabled) {
    const cotTpl = settings.cotTemplate && settings.cotTemplate.trim()
      ? settings.cotTemplate
      : DEFAULT_COT_TEMPLATE;
    const cot = applyTagAliases(cotTpl, tags);
    if (cot.trim()) {
      messages.push({ role: settings.cotTemplateRole, content: cot });
    }
  }

  messages.push({ role: settings.promptTemplateRole, content: promptContent });

  if (settings.cotEnabled) {
    const rawTrigger = settings.cotTrigger && settings.cotTrigger.trim()
      ? settings.cotTrigger.trim()
      : DEFAULT_COT_TRIGGER;
    const trigger = applyTagAliases(rawTrigger, tags);
    if (trigger.trim()) {
      messages.push({ role: settings.cotTriggerRole, content: trigger });
    }
  }

  const merged = mergeAdjacent(messages);

  // "Continue with an instruction": the short user requirement is appended at the
  // very end of the prompt so it sits closest to the completion point, regardless
  // of where the template places {extra}.
  const instruction = p.instruction?.trim();
  if (instruction) {
    const block = `[User instruction · 用户指令]\n${instruction}`;
    const last = merged[merged.length - 1];
    if (last && last.role === "assistant") {
      // Do not corrupt an assistant prefill; insert before it instead.
      merged.splice(merged.length - 1, 0, { role: "user", content: block });
    } else if (last) {
      last.content += `\n\n${block}`;
    } else {
      merged.push({ role: "user", content: block });
    }
  }

  return merged;
}

function mergeAdjacent(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      last.content += `\n${m.content}`;
    } else {
      out.push({ ...m });
    }
  }
  return out;
}

export interface TagSetOptions {
  completionTag?: string;
  cotTag?: string;
  stripTags?: unknown;
}

/** Resolved wrapper/strip tag names and their derived open/close forms. */
export class TagSet {
  readonly completion: string;
  readonly completionOpen: string;
  readonly completionClose: string;
  readonly thinking: string;
  readonly thinkingOpen: string;
  readonly thinkingClose: string;
  readonly strip: string[];
  readonly tails: string[];
  readonly maxTail: number;
  readonly hiddenOpens: string[];

  constructor(opts: TagSetOptions) {
    this.completion = normalizeTagName(opts.completionTag, DEFAULT_COMPLETION_TAG);
    let thinking = normalizeTagName(opts.cotTag, DEFAULT_COT_TAG);
    if (thinking === this.completion) {
      thinking = thinking === DEFAULT_COT_TAG ? "think" : DEFAULT_COT_TAG;
    }
    this.thinking = thinking;
    this.strip = normalizeTagList(opts.stripTags).filter(
      (t) => t !== this.completion && t !== this.thinking
    );
    this.completionOpen = `<${this.completion}>`;
    this.completionClose = `</${this.completion}>`;
    this.thinkingOpen = `<${this.thinking}>`;
    this.thinkingClose = `</${this.thinking}>`;
    const names = [this.completion, this.thinking, ...this.strip];
    this.tails = names.flatMap((n) => [`${n}>`, `/${n}>`]);
    this.maxTail = Math.max(1, ...this.tails.map((t) => t.length)) + 1;
    this.hiddenOpens = [this.thinking, ...this.strip].map((n) => `<${n}>`);
  }
}

export function tagSetFor(s: GhostwriterSettings): TagSet {
  return new TagSet({ completionTag: s.completionTag, cotTag: s.cotTag, stripTags: s.stripTags });
}

/** Rewrite the built-in wrapper tags in a prompt/template to the configured names. */
export function applyTagAliases(text: string, tags: TagSet): string {
  if (!text) return text;
  let out = text;
  if (tags.completion !== DEFAULT_COMPLETION_TAG) {
    out = out
      .replace(new RegExp(`<${DEFAULT_COMPLETION_TAG}>`, "g"), tags.completionOpen)
      .replace(new RegExp(`</${DEFAULT_COMPLETION_TAG}>`, "g"), tags.completionClose);
  }
  if (tags.thinking !== DEFAULT_COT_TAG) {
    out = out
      .replace(new RegExp(`<${DEFAULT_COT_TAG}>`, "g"), tags.thinkingOpen)
      .replace(new RegExp(`</${DEFAULT_COT_TAG}>`, "g"), tags.thinkingClose);
  }
  return out;
}

function streamPrefillThinking(settings: GhostwriterSettings, tags: TagSet): string {
  if (!settings.cotEnabled) return "";
  if (settings.cotTriggerRole !== "assistant") return "";
  const t = applyTagAliases(settings.cotTrigger ?? "", tags).trim();
  if (!t) return "";
  const lower = t.toLowerCase();
  const idx = lower.lastIndexOf(tags.thinkingOpen.toLowerCase());
  if (idx < 0) return "";
  return t.slice(idx);
}

export function extractThinking(full: string, tags: TagSet): string {
  const start = full.lastIndexOf(tags.thinkingOpen);
  if (start < 0) return "";
  const afterOpen = full.slice(start + tags.thinkingOpen.length);
  const end = afterOpen.indexOf(tags.thinkingClose);
  if (end >= 0) return afterOpen.slice(0, end);
  return afterOpen;
}

function trimOuter(s: string): string {
  return s.replace(/^[\s\r\n]+/, "").replace(/[\s\r\n]+$/, "");
}

/** Remove complete (or dangling) hidden-tag sections from text. */
function stripTagBlocks(text: string, names: string[]): string {
  let out = text;
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`<${esc}>[\\s\\S]*?</${esc}>`, "gi"), "");
    out = out.replace(new RegExp(`<${esc}>[\\s\\S]*$`, "i"), "");
  }
  return out;
}

export function extractCompletion(full: string, tags: TagSet): string {
  const start = full.lastIndexOf(tags.completionOpen);
  let body: string;
  if (start < 0) {
    // No opening tag: still drop a stray closing tag if the model emitted one.
    const close = full.indexOf(tags.completionClose);
    body = close >= 0 ? full.slice(0, close) : full;
  } else {
    const afterOpen = full.slice(start + tags.completionOpen.length);
    const end = afterOpen.lastIndexOf(tags.completionClose);
    body = end >= 0 ? afterOpen.slice(0, end) : afterOpen;
  }
  return trimOuter(stripTagBlocks(body, [tags.thinking, ...tags.strip]));
}

export function extractCompletionStrict(full: string, tags: TagSet): string {
  const start = full.lastIndexOf(tags.completionOpen);
  if (start < 0) return "";
  const afterOpen = full.slice(start + tags.completionOpen.length);
  const end = afterOpen.lastIndexOf(tags.completionClose);
  return end >= 0 ? afterOpen.slice(0, end) : afterOpen;
}

function joinUrl(base: string, path: string): string {
  if (base.endsWith("/")) base = base.slice(0, -1);
  if (path.startsWith("/")) path = path.slice(1);
  return `${base}/${path}`;
}

export async function fetchModels(
  apiBaseUrl: string,
  apiKey: string,
  extraHeaders?: Record<string, string>
): Promise<string[]> {
  const url = joinUrl(apiBaseUrl.trim(), "models");
  const headers: Record<string, string> = {};
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  Object.assign(headers, extraHeaders);
  const resp = await requestUrl({ url, method: "GET", headers, throw: false });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`API ${resp.status}: ${(resp.text || "failed to list models").slice(0, 300)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(resp.text);
  } catch {
    throw new Error("Models endpoint returned invalid JSON");
  }
  const container = json as { data?: unknown; models?: unknown };
  const arr = Array.isArray(container?.data)
    ? container.data
    : Array.isArray(container?.models)
      ? container.models
      : Array.isArray(json)
        ? json
        : [];
  const ids = arr
    .map((m: unknown) => (typeof m === "string" ? m : (m as { id?: unknown } | null)?.id))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

interface SSEEvent {
  done: boolean;
  delta?: string;
  cacheUsage?: CacheUsage;
  finishReason?: string;
}

function asTokenCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

function parseCacheUsage(raw: unknown): CacheUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as Record<string, unknown>;
  const hit = asTokenCount(usage.prompt_cache_hit_tokens);
  const miss = asTokenCount(usage.prompt_cache_miss_tokens);
  const prompt = asTokenCount(usage.prompt_tokens);
  if (hit === null && miss === null) return undefined;
  const hitTokens = hit ?? 0;
  const missTokens = miss ?? Math.max(0, (prompt ?? hitTokens) - hitTokens);
  return {
    promptTokens: prompt ?? hitTokens + missTokens,
    hitTokens,
    missTokens,
  };
}

export function formatCacheUsage(usage: CacheUsage): string {
  const accountedTokens = usage.hitTokens + usage.missTokens;
  const promptTokens = usage.promptTokens > 0 ? usage.promptTokens : accountedTokens;
  const rate = promptTokens > 0 ? usage.hitTokens / promptTokens : 0;
  return `${(rate * 100).toFixed(1)}% hit (${usage.hitTokens.toLocaleString()}/${promptTokens.toLocaleString()} prompt tokens)`;
}

function parseSSELine(line: string): SSEEvent | null {
  if (!line.startsWith("data:")) return null;
  const data = line.slice(5).trim();
  if (data === "[DONE]") return { done: true };
  try {
    const json = JSON.parse(data);
    const delta = json?.choices?.[0]?.delta?.content;
    return {
      done: false,
      delta: typeof delta === "string" ? delta : undefined,
      cacheUsage: parseCacheUsage(json?.usage),
      finishReason: typeof json?.choices?.[0]?.finish_reason === "string" ? json.choices[0].finish_reason : undefined,
    };
  } catch {
    return null;
  }
}

export function parseSSEBody(body: string): SSEEvent[] {
  const events: SSEEvent[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const event = parseSSELine(line);
    if (event?.done) break;
    if (event) events.push(event);
  }
  return events;
}

function ingestSSELine(line: string, state: StreamState, cb: CompletionCallbacks, tags: TagSet): boolean {
  const event = parseSSELine(line.trim());
  if (!event) return false;
  if (event.done) return true;
  if (event.cacheUsage) state.cacheUsage = event.cacheUsage;
  if (event.delta) ingestDelta(state, event.delta, cb, tags);
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

type StreamMode = "detect" | "raw" | "tag";

interface StreamState {
  full: string;
  mode: StreamMode;
  rawEmitted: boolean;
  prevThinking: string;
  prevCompletion: string;
  leadingStripped: boolean;
  tailBuffer: string;
  cacheUsage?: CacheUsage;
}

function newStreamState(prefill: string): StreamState {
  return {
    full: prefill,
    mode: prefill ? "tag" : "detect",
    rawEmitted: false,
    prevThinking: "",
    prevCompletion: "",
    leadingStripped: false,
    tailBuffer: "",
    cacheUsage: undefined,
  };
}

const TRAILING_NL = /[\r\n]+$/;

function rawFeed(state: StreamState, delta: string, cb: CompletionCallbacks, tags: TagSet): void {
  let d = delta;
  if (!state.leadingStripped) {
    d = d.replace(/^[\s\r\n]+/, "");
    if (d) state.leadingStripped = true;
  }
  flushTrailingSafe(state, d, cb, tags);
}

/** Switch to strict tag extraction; if plain text was already streamed, ask receivers to clear it. */
function enterTagMode(state: StreamState, cb: CompletionCallbacks): void {
  state.mode = "tag";
  if (state.rawEmitted) cb.onRestart?.();
  state.rawEmitted = false;
  state.prevCompletion = "";
  state.prevThinking = "";
}

function ingestDelta(state: StreamState, delta: string, cb: CompletionCallbacks, tags: TagSet): void {
  state.full += delta;

  if (state.mode === "detect") {
    const hasOpen =
      state.full.includes(tags.completionOpen) || tags.hiddenOpens.some((o) => state.full.includes(o));
    if (hasOpen) {
      enterTagMode(state, cb);
    } else {
      const probe = state.full.replace(/^[\s\r\n]+/, "");
      if (!probe) return;
      if (probe.startsWith("<")) {
        const lt = probe.lastIndexOf("<");
        const cand = probe.slice(lt);
        if (cand.length <= tags.maxTail && possibleTagPrefix(cand, tags)) return;
      }
      // Commit to plain-text mode; nothing was emitted while detecting,
      // so replaying the whole buffer through the raw path is safe.
      state.mode = "raw";
      const buffered = state.full;
      state.full = "";
      ingestDelta(state, buffered, cb, tags);
      return;
    }
  }

  const hasCompletion = state.full.includes(tags.completionOpen);
  const hasThinking = state.full.includes(tags.thinkingOpen);

  if (state.mode === "raw") {
    // Locked raw: a late wrapper tag from a misbehaving model is streamed as-is;
    // the final onDone text still strips it.
    rawFeed(state, delta, cb, tags);
    if (delta) state.rawEmitted = true;
    return;
  }

  if (hasThinking) {
    const curThinking = extractThinking(state.full, tags);
    if (curThinking.length > state.prevThinking.length) {
      cb.onThinkingDelta?.(curThinking.slice(state.prevThinking.length));
      state.prevThinking = curThinking;
    }
  }

  if (!hasCompletion) return;

  let curCompletion = extractCompletionStrict(state.full, tags);
  curCompletion = curCompletion.replace(/^[\s\r\n]+/, "");
  if (!state.leadingStripped && curCompletion) {
    state.leadingStripped = true;
  }
  if (curCompletion.length > state.prevCompletion.length) {
    const toEmit = curCompletion.slice(state.prevCompletion.length);
    state.prevCompletion = curCompletion;
    flushTrailingSafe(state, toEmit, cb, tags);
  }
}

/** True if "<..." fragment could still grow into one of our configured tags. */
function possibleTagPrefix(fragment: string, tags: TagSet): boolean {
  if (!fragment.startsWith("<")) return false;
  const rest = fragment.slice(1);
  return tags.tails.some((t) => t.startsWith(rest));
}

function flushTrailingSafe(
  state: StreamState,
  chunk: string,
  cb: CompletionCallbacks,
  tags: TagSet
): void {
  if (!chunk) return;
  const combined = state.tailBuffer + chunk;
  state.tailBuffer = "";
  let lastNon = combined.length;
  while (lastNon > 0 && /[\r\n]/.test(combined[lastNon - 1])) lastNon--;
  // Hold back a trailing "<..." fragment that may be the start of a wrapper tag,
  // so tag characters never leak into the visible completion.
  const lt = combined.lastIndexOf("<", Math.max(0, lastNon - 1));
  let safeEnd = lastNon;
  if (lt >= 0 && lastNon - lt <= tags.maxTail) {
    if (possibleTagPrefix(combined.slice(lt, lastNon), tags)) safeEnd = lt;
  }
  const safe = combined.slice(0, safeEnd);
  const tail = combined.slice(safeEnd);
  if (safe) cb.onCompletionDelta?.(safe);
  if (tail) state.tailBuffer = tail;
}

/** Commit any undecided buffer and emit whatever was held back (e.g. a trailing "<" that was plain text). */
function finalizeStream(state: StreamState, cb: CompletionCallbacks, tags: TagSet): void {
  if (state.mode === "detect") {
    state.mode = "raw";
    const buffered = state.full;
    state.full = "";
    ingestDelta(state, buffered, cb, tags);
  }
  if (state.tailBuffer) {
    cb.onCompletionDelta?.(state.tailBuffer);
    state.tailBuffer = "";
  }
}

export function apiError(status: number, body: string): Error {
  const text = (body || "request failed").trim();
  const snippet = text.length > 600 ? `${text.slice(0, 600)}… (${text.length} chars total)` : text;
  return new Error(`API ${status}: ${snippet}`);
}

export class CompletionService {
  constructor(private settings: () => GhostwriterSettings) {}

  private headers(): Record<string, string> {
    const s = this.settings();
    const h: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const key = generationProvider(s).apiKey;
    if (key) h["Authorization"] = `Bearer ${key}`;
    return Object.assign(h, parseCustomHeaders(s.customHeaders));
  }

  private body(params: CompletionParams, stream: boolean): string {
    return JSON.stringify(this.buildPayload(params, stream));
  }

  buildPayload(params: CompletionParams, stream: boolean): {
    model: string;
    messages: ChatMessage[];
    max_tokens: number;
    temperature: number;
    stream: boolean;
    stream_options?: { include_usage: boolean };
  } {
    const s = this.settings();
    return {
      model: generationModelId(s),
      messages: buildMessages(params, s),
      max_tokens: s.maxTokens,
      temperature: s.temperature,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
  }

  async complete(
    params: CompletionParams,
    cb: CompletionCallbacks,
    signal: AbortSignal
  ): Promise<void> {
    const s = this.settings();
    const provider = generationProvider(s);
    if (!provider.apiBaseUrl.trim()) {
      cb.onError(new Error("No API Base URL configured (Settings → Providers)"));
      return;
    }
    const url = joinUrl(provider.apiBaseUrl, "chat/completions");
    const payload = this.body(params, s.stream);
    const timeoutSec = Math.max(5, Math.floor(Number(s.requestTimeoutSec ?? 120) || 120));

    // A hung provider must produce an error instead of an endless "Generating…" state.
    const ctrl = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => ctrl.abort();
    if (signal.aborted) ctrl.abort();
    signal.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutSec * 1000);
    const wire = ctrl.signal;

    try {
      if (s.stream) {
        const nodeOk = await this.completeStreamingNode(url, params, cb, wire);
        if (nodeOk) return;
        if (wire.aborted) return;
        const fetchOk = await this.completeStreamingFetch(url, params, cb, wire);
        if (fetchOk) return;
        if (wire.aborted) return;
        await this.completeStreamingRequestUrl(url, params, cb, wire);
      } else {
        await this.completeOneShot(url, params, cb, wire);
      }
      if (timedOut) {
        cb.onError(new Error(`Request timed out after ${timeoutSec}s (provider did not respond)`));
      }
    } catch (err) {
      if (signal.aborted) return;
      if (timedOut) {
        cb.onError(new Error(`Request timed out after ${timeoutSec}s (provider did not respond)`));
        return;
      }
      if ((err as Error).name === "AbortError") return;
      this.logFailure(url, s, payload, err as Error);
      cb.onError(err as Error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onOuterAbort);
    }
  }

  private logFailure(url: string, s: GhostwriterSettings, payload: string, err: Error): void {
    let messagesChars = 0;
    try {
      const parsed = JSON.parse(payload) as { messages?: { content?: string }[] };
      messagesChars = (parsed.messages ?? []).reduce((a, m) => a + (m.content?.length ?? 0), 0);
    } catch {
      // ignore
    }
    console.error(
      "[ghostwriter] completion failed",
      { url, model: generationModelId(s), stream: s.stream, messagesChars, error: err }
    );
  }

  private async completeOneShot(
    url: string,
    params: CompletionParams,
    cb: CompletionCallbacks,
    signal: AbortSignal
  ): Promise<void> {
    const resp = await this.request(url, this.body(params, false), signal);
    if (signal.aborted) return;
    if (resp.status < 200 || resp.status >= 300) {
      throw apiError(resp.status, resp.text);
    }
    let content = "";
    let cacheUsage: CacheUsage | undefined;
    try {
      const json = JSON.parse(resp.text);
      content = json?.choices?.[0]?.message?.content ?? "";
      cacheUsage = parseCacheUsage(json?.usage);
    } catch {
      content = "";
    }
    const tags = tagSetFor(this.settings());
    const prefilled = streamPrefillThinking(this.settings(), tags);
    const fullContent = prefilled + content;
    const thinking = extractThinking(fullContent, tags);
    // Always strip thinking/completion wrappers, whether or not CoT is enabled.
    const completion = extractCompletion(fullContent, tags);
    if (thinking) cb.onThinkingDelta?.(thinking);
    if (completion) cb.onCompletionDelta?.(completion);
    cb.onDone(completion, thinking, cacheUsage);
  }

  private async completeStreamingNode(
    url: string,
    params: CompletionParams,
    cb: CompletionCallbacks,
    signal: AbortSignal
  ): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    const lib = parsed.protocol === "https:" ? nodeHttps : nodeHttp;
    if (!lib) return false;
    const body = this.body(params, true);
    const headers = {
      ...this.headers(),
      Accept: "text/event-stream",
      "Accept-Encoding": "identity",
      "Content-Length": String(new TextEncoder().encode(body).length),
    };
    const tags = tagSetFor(this.settings());

    return new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      let resolved = false;
      const done = (r: boolean) => {
        if (resolved) return;
        resolved = true;
        resolve(r);
      };

      const state = newStreamState(streamPrefillThinking(this.settings(), tags));
      let buffer = "";
      let errorBody = "";

      const options: nodeHttps.RequestOptions = {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers,
      };

      let req: nodeHttp.ClientRequest;
      try {
        req = lib.request(options, (res) => {
          const status = res.statusCode ?? 0;
          const ok = status >= 200 && status < 300;
          res.setEncoding("utf-8");

          res.on("data", (chunk: string) => {
            if (signal.aborted) {
              req.destroy();
              return;
            }
            if (!ok) {
              errorBody += chunk;
              return;
            }
            buffer += chunk;
            let idx: number;
            while ((idx = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (!line) continue;
              if (ingestSSELine(line, state, cb, tags)) {
                buffer = "";
                break;
              }
            }
          });

          res.on("end", () => {
            if (signal.aborted) {
              done(false);
              return;
            }
            if (!ok) {
              cb.onError(new Error(`API ${status}: ${errorBody || "request failed"}`));
              done(true);
              return;
            }
            if (buffer.trim()) ingestSSELine(buffer, state, cb, tags);
            finalizeStream(state, cb, tags);
            cb.onDone(
              extractCompletion(state.full, tags),
              extractThinking(state.full, tags),
              state.cacheUsage
            );
            done(true);
          });

          res.on("error", (err: Error) => {
            if (signal.aborted) {
              done(false);
              return;
            }
            cb.onError(err);
            done(true);
          });
        });
      } catch {
        done(false);
        return;
      }

      req.on("error", (err: Error) => {
        if (signal.aborted) {
          done(false);
          return;
        }
        done(false);
      });

      signal.addEventListener("abort", () => {
        req.destroy();
        done(false);
      }, { once: true });

      req.write(body);
      req.end();
    });
  }

  private async completeStreamingFetch(
    url: string,
    params: CompletionParams,
    cb: CompletionCallbacks,
    signal: AbortSignal
  ): Promise<boolean> {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { ...this.headers(), Accept: "text/event-stream" },
        body: this.body(params, true),
        signal,
      });
      if (!resp.ok || !resp.body) {
        return false;
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      const tags = tagSetFor(this.settings());
      const state = newStreamState(streamPrefillThinking(this.settings(), tags));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
           const line = buffer.slice(0, idx).trim();
           buffer = buffer.slice(idx + 1);
           if (!line) continue;
           if (ingestSSELine(line, state, cb, tags)) {
             buffer = "";
             break;
           }
         }
       }
       if (buffer.trim()) ingestSSELine(buffer, state, cb, tags);
       finalizeStream(state, cb, tags);
       cb.onDone(extractCompletion(state.full, tags), extractThinking(state.full, tags), state.cacheUsage);
      return true;
    } catch (err) {
      if (signal.aborted) return false;
      return false;
    }
  }

  private async completeStreamingRequestUrl(
    url: string,
    params: CompletionParams,
    cb: CompletionCallbacks,
    signal: AbortSignal
  ): Promise<void> {
    const resp = await this.request(url, this.body(params, true), signal);
    if (signal.aborted) return;
    if (resp.status < 200 || resp.status >= 300) {
      throw apiError(resp.status, resp.text);
    }
    const deltas = parseSSEBody(resp.text);
    const tags = tagSetFor(this.settings());
    const state = newStreamState(streamPrefillThinking(this.settings(), tags));
    for (const event of deltas) {
      if (signal.aborted) return;
      if (event.cacheUsage) state.cacheUsage = event.cacheUsage;
      if (event.delta) ingestDelta(state, event.delta, cb, tags);
      await sleep(15);
    }
    finalizeStream(state, cb, tags);
    cb.onDone(extractCompletion(state.full, tags), extractThinking(state.full, tags), state.cacheUsage);
  }

  private async request(
    url: string,
    body: string,
    signal: AbortSignal
  ): Promise<{ status: number; text: string }> {
    const headers = this.headers();
    if (this.settings().stream) headers["Accept"] = "text/event-stream";

    const reqPromise = requestUrl({
      url,
      method: "POST",
      headers,
      contentType: "application/json",
      body,
      throw: false,
    });

    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      reqPromise.then(
        (r) => {
          signal.removeEventListener("abort", onAbort);
          resolve({ status: r.status, text: r.text });
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        }
      );
    });
  }
}

import type { ShellContext } from "../shell/workspace.js";
import type { CatalogItem } from "../receipt-editor/client.js";
import { requestSignal } from "../request-signal.js";
import { priceJson } from "../lot-prices/client.js";
import { parseRubles } from "../settings/fields.js";
import { isUuid, record, timestamp, MAX_QUANTITY } from "../../stock/schema.js";
type Group = "flowers" | "packaging";
type CoverageRow = { group: Group; classified: number; opened: number };
type Coverage =
  | { phase: "idle" | "loading" | "error" }
  | { phase: "ready"; groups: readonly CoverageRow[]; hasSalesWithUnknownStockUsage: boolean };
type Line = { productId: string; name: string; actual: string; price: string };
type Classification = {
  productId: string;
  group: Group | null;
  version: number;
  canChange: boolean;
  canOpen: boolean;
};
type Proposal = {
  kind: "classify" | "confirm";
  commandId: string;
  objectId: string;
  body: string;
  group: Group;
  lines: { productId: string; actualUnits: number; retailPriceMinor: string }[];
  version: number;
};
type State = {
  phase:
    | "inactive"
    | "ready"
    | "loading"
    | "editing"
    | "confirming"
    | "saving"
    | "unknown"
    | "applied"
    | "error";
  group: Group | "";
  lines: Line[];
  selected: CatalogItem | null;
  classification: Classification | null;
  proposal: Proposal | null;
  issue: string;
  coverage: Coverage;
};
const idleCoverage = { phase: "idle" } as const;
const initial = (
  phase: State["phase"],
  coverage: Coverage = idleCoverage,
): State => ({
  phase,
  group: "",
  lines: [],
  selected: null,
  classification: null,
  proposal: null,
  issue: "",
  coverage,
});
const hidden = initial("inactive");

function readCoverage(raw: unknown, locationId: string): Coverage {
  if (
    !record(raw) || Object.keys(raw).length !== 3 ||
    raw.locationId !== locationId ||
    typeof raw.hasSalesWithUnknownStockUsage !== "boolean" ||
    !Array.isArray(raw.groups) || raw.groups.length !== 2
  ) throw Error();
  const rows = raw.groups;
  const groups = (["flowers", "packaging"] as const).map((group, index) => {
    const row: unknown = rows[index];
    if (!record(row) || Object.keys(row).length !== 3 || row.group !== group)
      throw Error();
    const { classified, opened } = row;
    if (
      typeof classified !== "number" || !Number.isSafeInteger(classified) ||
      typeof opened !== "number" || !Number.isSafeInteger(opened) ||
      opened < 0 || opened > classified
    ) throw Error();
    return { group, classified, opened };
  });
  return { phase: "ready", groups, hasSalesWithUnknownStockUsage: raw.hasSalesWithUnknownStockUsage };
}

export class OpeningSession {
  readonly actions;
  readonly canWrite: boolean;
  #state = initial("inactive");
  #saved: State | null = null;
  #lease: object | null = null;
  #revision: number | null = null;
  #pending: AbortController | null = null;
  #coveragePending: AbortController | null = null;
  #terminal = false;
  #listeners = new Set<() => void>();
  constructor(
    private context: ShellContext,
    private denied: () => void,
    private verified: () => number | null,
    private fetcher: typeof fetch,
    private blocked: () => boolean,
    private applied: () => void = () => {},
  ) {
    this.canWrite =
      context.access.role === "admin" &&
      ["section.stock", "stock.read", "stock.correct"].every((p) =>
        context.access.permissions.includes(p),
      ) &&
      (context.location.kind !== "warehouse" ||
        context.access.permissions.includes("stock.hidden.read"));
    const self = this;
    this.actions = Object.freeze({
      get snapshot() {
        return self.snapshot;
      },
      get lease() {
        return self.lease;
      },
      subscribe: this.subscribe,
      loadCoverage: (l: object | null) => this.loadCoverage(l),
      start: (l: object | null) => this.start(l),
      group: (v: Group, l: object | null) => this.group(v, l),
      select: (p: CatalogItem, l: object | null) => this.select(p, l),
      classify: (l: object | null) => this.classify(l),
      add: (l: object | null) => this.add(l),
      edit: (
        id: string,
        key: "actual" | "price",
        v: string,
        l: object | null,
      ) => this.edit(id, key, v, l),
      remove: (id: string, l: object | null) => this.remove(id, l),
      prepare: (l: object | null) => this.prepare(l),
      back: (l: object | null) => this.back(l),
      send: (l: object | null) => this.send(l, false),
      retry: (l: object | null) => this.send(l, true),
      cancel: (l: object | null) => this.cancel(l),
    });
  }
  #live(l: object | null) {
    return (
      !!l &&
      l === this.#lease &&
      this.#revision !== null &&
      this.#revision === this.verified() &&
      !this.#terminal
    );
  }
  get lease() {
    return this.#live(this.#lease) ? this.#lease : null;
  }
  get snapshot() {
    return this.lease ? this.#state : hidden;
  }
  get active() {
    return !["inactive", "ready", "applied"].includes(this.#state.phase);
  }
  subscribe = (f: () => void) => {
    if (this.#terminal) return () => {};
    this.#listeners.add(f);
    return () => {
      this.#listeners.delete(f);
    };
  };
  #set(p: Partial<State>) {
    this.#state = { ...this.#state, ...p };
    const state = this.#state;
    let failure: unknown;
    for (const f of this.#listeners) {
      if (this.#state !== state) break;
      try { f(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }
  activate() {
    if (this.#terminal || this.#lease || !this.canWrite) return;
    const revision = this.verified();
    if (revision === null) return;
    this.#revision = revision;
    this.#lease = {};
    this.#state = this.#saved ?? initial("ready");
    this.#saved = null;
    this.#set({});
  }
  suspend() {
    if (!this.#lease) return;
    const draft = { ...this.#state, coverage: idleCoverage };
    this.#saved =
      draft.phase === "saving"
        ? { ...draft, phase: "unknown" }
        : draft.phase === "loading"
          ? { ...draft, phase: "editing", classification: null, selected: null }
          : draft;
    const pending = this.#pending;
    this.#pending = null;
    this.#lease = null;
    this.#revision = null;
    this.#stopCoverage();
    pending?.abort();
    this.#state = initial("inactive");
    this.#set({});
  }
  dispose() {
    try { this.suspend(); } finally {
      this.#terminal = true;
      this.#saved = null;
      this.#pending = null;
      this.#lease = null;
      this.#revision = null;
      this.#state = initial("inactive");
      this.#listeners.clear();
    }
  }
  #stopCoverage() {
    const pending = this.#coveragePending;
    this.#coveragePending = null;
    pending?.abort();
  }
  async loadCoverage(l: object | null) {
    if (
      !this.#live(l) ||
      this.#state.phase === "saving" ||
      this.#state.coverage.phase === "loading"
    ) return;
    const pending = new AbortController();
    this.#coveragePending = pending;
    const live = () => this.#coveragePending === pending && this.#live(l);
    let coverage: Coverage = { phase: "error" };
    let denied = false;
    try {
      this.#set({ coverage: { phase: "loading" } });
      if (!live()) return;
      const signal = requestSignal(pending.signal, 10000);
      const response = await this.fetcher("/stock/openings/coverage", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal,
      });
      if (!live() || signal.aborted || response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        denied = !signal.aborted && (response.status === 401 || response.status === 403);
      } else {
        coverage = readCoverage(await priceJson(response, signal), this.context.location.id);
      }
    } catch {
      // The coverage error is independent of the current draft.
    }
    if (!live()) return;
    this.#coveragePending = null;
    if (denied) {
      try { this.suspend(); } finally { this.denied(); }
    } else {
      this.#set({ coverage });
    }
  }
  start(l: object | null) {
    if (
      this.#live(l) &&
      !this.blocked() &&
      ["ready", "applied"].includes(this.#state.phase)
    )
      this.#set(initial("editing", this.#state.coverage));
  }
  group(v: Group, l: object | null) {
    if (
      this.#live(l) &&
      this.#state.phase === "editing" &&
      !this.#state.lines.length &&
      ["flowers", "packaging"].includes(v)
    )
      this.#set({ group: v, selected: null, classification: null, issue: "" });
  }
  async select(p: CatalogItem, l: object | null) {
    if (
      !this.#live(l) ||
      this.blocked() ||
      this.#state.phase !== "editing" ||
      !this.#state.group ||
      !isUuid(p.id) ||
      this.#state.lines.some((x) => x.productId === p.id)
    )
      return;
    const pending = new AbortController();
    this.#pending = pending;
    this.#set({
      phase: "loading",
      selected: p,
      classification: null,
      issue: "",
    });
    const live = () => this.#pending === pending && this.#live(l);
    if (!live()) return;
    try {
      const signal = requestSignal(pending.signal, 10000);
      const response = await this.fetcher(
        "/stock/openings/classifications/" + encodeURIComponent(p.id),
        {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          signal,
        },
      );
      if ([401, 403].includes(response.status)) {
        if (live()) {
          this.#pending = null;
          this.suspend();
          this.denied();
        }
        return;
      }
      if (response.status !== 200) throw Error();
      const v = await priceJson(response, signal);
      if (
        !record(v) ||
        v.productId !== p.id ||
        v.locationId !== this.context.location.id ||
        !(
          v.group === null ||
          v.group === "flowers" ||
          v.group === "packaging"
        ) ||
        !Number.isSafeInteger(v.version) ||
        (v.version as number) < 0 ||
        (v.group === null) !== (v.version === 0) ||
        typeof v.canChange !== "boolean" ||
        typeof v.canOpen !== "boolean"
      )
        throw Error();
      if (live()) {
        this.#pending = null;
        this.#set({
          phase: "editing",
          classification: {
            productId: p.id,
            group: v.group,
            version: v.version as number,
            canChange: v.canChange,
            canOpen: v.canOpen,
          },
        });
      }
    } catch {
      if (live()) {
        this.#pending = null;
        this.#set({ phase: "editing", issue: "Не удалось проверить товар." });
      }
    }
  }
  classify(l: object | null) {
    const { classification: c, group: g, selected } = this.#state;
    if (
      !this.#live(l) ||
      this.blocked() ||
      this.#state.phase !== "editing" ||
      !c ||
      !selected ||
      !g ||
      c.group === g ||
      !c.canChange
    )
      return;
    const commandId = crypto.randomUUID();
    const body = JSON.stringify({
      schemaVersion: 1,
      commandId,
      objectId: c.productId,
      expectedVersion: c.version,
      type: "stock.opening.classify",
      payload: { group: g },
    });
    this.#set({
      phase: "confirming",
      proposal: {
        kind: "classify",
        commandId,
        objectId: c.productId,
        body,
        group: g,
        lines: [],
        version: c.version,
      },
    });
  }
  add(l: object | null) {
    const { classification: c, selected, group: g, lines } = this.#state;
    if (
      !this.#live(l) ||
      this.blocked() ||
      this.#state.phase !== "editing" ||
      !c ||
      !selected ||
      !g ||
      c.group !== g ||
      !c.canOpen ||
      lines.some((x) => x.productId === selected.id)
    )
      return;
    this.#set({
      lines: [
        ...lines,
        { productId: selected.id, name: selected.name, actual: "", price: "" },
      ],
      selected: null,
      classification: null,
      issue: "",
    });
  }
  edit(id: string, key: "actual" | "price", v: string, l: object | null) {
    if (this.#live(l) && this.#state.phase === "editing" && v.length <= 25)
      this.#set({
        lines: this.#state.lines.map((x) =>
          x.productId === id ? { ...x, [key]: v } : x,
        ),
      });
  }
  remove(id: string, l: object | null) {
    if (this.#live(l) && this.#state.phase === "editing")
      this.#set({ lines: this.#state.lines.filter((x) => x.productId !== id) });
  }
  prepare(l: object | null) {
    const { group, lines } = this.#state;
    if (
      !this.#live(l) ||
      this.blocked() ||
      this.#state.phase !== "editing" ||
      !group ||
      !lines.length
    )
      return;
    if (
      lines.some(
        (x) =>
          !/^(0|[1-9][0-9]{0,9})$/.test(x.actual) ||
          Number(x.actual) > MAX_QUANTITY ||
          parseRubles(x.price) === null,
      )
    ) {
      this.#set({ issue: "Укажите количество и цену для каждого товара." });
      return;
    }
    const entries = lines.map((x) => ({
      productId: x.productId,
      actualUnits: Number(x.actual),
      retailPriceMinor: parseRubles(x.price)!,
    }));
    const commandId = crypto.randomUUID(),
      objectId = crypto.randomUUID(),
      body = JSON.stringify({
        schemaVersion: 1,
        commandId,
        objectId,
        expectedVersion: 0,
        type: "stock.opening.confirm",
        payload: { group, lines: entries },
      });
    this.#set({
      phase: "confirming",
      issue: "",
      proposal: {
        kind: "confirm",
        commandId,
        objectId,
        body,
        group,
        lines: entries,
        version: 0,
      },
    });
  }
  back(l: object | null) {
    if (this.#live(l) && this.#state.phase === "confirming")
      this.#set({ phase: "editing", proposal: null });
  }
  cancel(l: object | null) {
    if (
      this.#live(l) &&
      ["editing", "confirming", "error"].includes(this.#state.phase)
    )
      this.#set(initial("ready", this.#state.coverage));
  }
  async send(l: object | null, retry: boolean) {
    const p = this.#state.proposal;
    if (
      !this.#live(l) ||
      this.blocked() ||
      !p ||
      this.#state.phase !== (retry ? "unknown" : "confirming")
    )
      return;
    const pending = new AbortController();
    this.#pending = pending;
    this.#stopCoverage();
    this.#set({ phase: "saving", coverage: idleCoverage });
    const live = () => this.#pending === pending && this.#live(l);
    if (!live()) return;
    try {
      const signal = requestSignal(pending.signal, 10000),
        response = await this.fetcher(
          p.kind === "classify"
            ? "/stock/openings/classifications/commands"
            : "/stock/openings/commands",
          {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store",
            redirect: "error",
            signal,
            headers: { "content-type": "application/json" },
            body: p.body,
          },
        );
      if ([401, 403].includes(response.status)) {
        if (live()) {
          this.#pending = null;
          this.suspend();
          this.denied();
        }
        return;
      }
      const v = await priceJson(response, signal);
      if (!live()) return;
      if (
        response.status === 400 &&
        record(v) &&
        v.error === "VALIDATION_ERROR" &&
        Object.keys(v).length === 1
      ) {
        this.#pending = null;
        this.#set({
          phase: "editing",
          proposal: null,
          classification: null,
          issue: "Данные не сохранены. Проверьте товар и значения.",
        });
        return;
      }
      if (
        p.kind === "classify" &&
        response.status === 409 &&
        record(v) &&
        v.outcome === "version_conflict" &&
        v.commandId === p.commandId &&
        v.objectId === p.objectId &&
        Number.isSafeInteger(v.version) &&
        (v.version as number) > p.version &&
        record(v.data) &&
        v.data.productId === p.objectId &&
        v.data.locationId === this.context.location.id &&
        (v.data.group === "flowers" || v.data.group === "packaging")
      ) {
        this.#pending = null;
        this.#set({
          phase: "editing",
          proposal: null,
          classification: null,
          issue: "Группа товара изменилась. Проверьте товар снова.",
        });
        return;
      }
      if (
        response.status !== 200 ||
        !record(v) ||
        v.outcome !== "applied" ||
        v.commandId !== p.commandId ||
        v.objectId !== p.objectId ||
        v.version !== p.version + 1 ||
        !record(v.data)
      )
        throw Error();
      const d = v.data;
      if (d.locationId !== this.context.location.id || d.group !== p.group)
        throw Error();
      if (p.kind === "classify") {
        if (d.productId !== p.objectId) throw Error();
        if (live()) {
          this.#pending = null;
          this.#set({
            phase: "editing",
            proposal: null,
            classification: null,
            issue: "Группа сохранена. Проверьте товар ещё раз.",
          });
        }
        return;
      }
      if (
        d.id !== p.objectId ||
        d.actorId !== this.context.actorId ||
        !timestamp(d.occurredAt) ||
        !Array.isArray(d.lines) ||
        d.lines.length !== p.lines.length ||
        !d.lines.every(
          (x: unknown, i: number) =>
            record(x) &&
            x.productId === p.lines[i]!.productId &&
            x.actualUnits === p.lines[i]!.actualUnits &&
            x.retailPriceMinor === p.lines[i]!.retailPriceMinor &&
            (x.actualUnits === 0 ? x.lotId === null : isUuid(x.lotId)),
        )
      )
        throw Error();
      if (live()) {
        this.#pending = null;
        this.#saved = null;
        try { this.#set({ ...initial("applied") }); } finally {
          this.applied();
        }
      }
    } catch {
      if (live()) {
        this.#pending = null;
        this.#set({ phase: "unknown" });
      }
    }
  }
}

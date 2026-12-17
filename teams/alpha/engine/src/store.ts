import { AgentState, DEFAULT_STATUS_OPTS, type StatusOpts } from "./agent.js";
import type { Agent, AgentDetail, AgentEvent, Floor, FloorStats, Project, ServerMessage, SourceStatus, Vendor } from "./types.js";
import { baseName, iso } from "./util.js";

export type Listener = (msg: ServerMessage) => void;

export interface StoreOpts extends StatusOpts {
  /** agents with no activity for longer than this are dropped from the floor */
  windowHours: number;
}

export const DEFAULT_STORE_OPTS: StoreOpts = { ...DEFAULT_STATUS_OPTS, windowHours: 24 };

/**
 * Sole owner of the normalised state model. Adapters mutate AgentStates; the store
 * coalesces changes into contract messages (flush every 250 ms ⇒ ≤ 4 agent frames/s/agent),
 * applies time-based decay once a second and sends stats at ≤ 1 Hz.
 */
export class Store {
  readonly agents = new Map<string, AgentState>();
  private projectsSent = new Map<string, string>(); // id → JSON last sent
  /** last view sent per visible agent (also feeds stats/projects cheaply) */
  private views = new Map<string, Agent>();
  private projectPaths = new Map<string, string>();
  private listeners = new Set<Listener>();
  private seq = 0;
  private rates: { kind: "tokens" | "tools"; n: number; ts: number }[] = [];
  private timers: NodeJS.Timeout[] = [];
  private lastStatsJson = "";
  sources: SourceStatus[] = [];
  /** raw cwd strings seen anywhere (used to resolve Gemini project hashes) */
  readonly knownCwds = new Set<string>();
  readonly startedAt = Date.now();
  now: () => number = Date.now;
  readonly lookup = (id: string) => this.agents.get(id);

  constructor(readonly opts: StoreOpts = DEFAULT_STORE_OPTS) {}

  start(): void {
    this.timers.push(setInterval(() => this.flush(), 250));
    this.timers.push(setInterval(() => this.tickStatus(), 1000));
    this.timers.push(setInterval(() => this.sweep(), 60_000));
    for (const t of this.timers) t.unref?.();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  broadcast(msg: ServerMessage): void {
    this.emit(msg);
  }

  private emit(msg: ServerMessage): void {
    for (const l of this.listeners) {
      try {
        l(msg);
      } catch {
        /* a broken client must not break the store */
      }
    }
  }

  getOrCreate(init: { id: string; vendor: Vendor; kind: "session" | "subagent"; sessionId: string; parentId?: string; ts: number }): AgentState {
    let a = this.agents.get(init.id);
    if (!a) {
      a = new AgentState(
        init,
        (ag, kind, summary, ts, tool) => this.addEvent(ag, kind, summary, ts, tool),
        (kind, n, ts) => this.addRate(kind, n, ts),
      );
      this.agents.set(init.id, a);
      if (init.parentId) {
        const p = this.agents.get(init.parentId);
        if (p) {
          p.childIds.add(init.id);
          p.dirty = true;
        }
      }
    }
    return a;
  }

  /** Link a parent and child once both exist (order of discovery is arbitrary). */
  relink(): void {
    for (const a of this.agents.values()) {
      if (a.parentId) {
        const p = this.agents.get(a.parentId);
        if (p && !p.childIds.has(a.id)) {
          p.childIds.add(a.id);
          p.dirty = true;
        }
        if (p && a.parentToolUseId && p.toolUseToChild.get(a.parentToolUseId) !== a.id) {
          p.toolUseToChild.set(a.parentToolUseId, a.id);
          p.dirty = true;
        }
        if (p && !a.projectId && p.projectId) {
          a.projectId = p.projectId;
          a.dirty = true;
        }
      }
    }
  }

  setProjectPath(id: string, path: string): void {
    if (!this.projectPaths.has(id)) this.projectPaths.set(id, path);
  }

  private addEvent(a: AgentState, kind: AgentEvent["kind"], summary: string, ts: number, tool?: string): void {
    const ev: AgentEvent = { seq: ++this.seq, ts: iso(ts), agentId: a.id, kind, summary };
    if (tool) ev.tool = tool;
    a.pushEvent(ev);
    if (!a.replaying) this.emit({ t: "event", event: ev });
  }

  private addRate(kind: "tokens" | "tools", n: number, ts: number): void {
    const now = this.now();
    if (ts < now - 60_000 || ts > now + 60_000) return; // backfill does not count as live throughput
    this.rates.push({ kind, n, ts });
  }

  // ---------- snapshots ----------

  private visible(a: AgentState): boolean {
    return a.projectId !== "" && a.lastActivity >= this.now() - this.opts.windowHours * 3600_000;
  }

  agentView(a: AgentState): Agent {
    return a.toAgent(this.now(), this.opts, this.lookup);
  }

  listAgents(): Agent[] {
    const out: Agent[] = [];
    for (const a of this.agents.values()) if (this.visible(a)) out.push(this.agentView(a));
    return out;
  }

  projects(agents: Agent[] = this.listAgents()): Project[] {
    const map = new Map<string, Project & { _branchTs: number; _last: number }>();
    for (const a of agents) {
      let p = map.get(a.projectId);
      if (!p) {
        const path = this.projectPaths.get(a.projectId) ?? a.projectId;
        p = { id: a.projectId, name: baseName(path), path, agentIds: [], activeCount: 0, lastActivity: a.lastActivity, _branchTs: 0, _last: 0 };
        map.set(a.projectId, p);
      }
      p.agentIds.push(a.id);
      if (a.status !== "idle" && a.status !== "done") p.activeCount++;
      const la = Date.parse(a.lastActivity);
      if (la > p._last) {
        p._last = la;
        p.lastActivity = a.lastActivity;
      }
      if (a.gitBranch && la >= p._branchTs) {
        p._branchTs = la;
        p.gitBranch = a.gitBranch;
      }
    }
    return [...map.values()].map(({ _branchTs, _last, ...p }) => {
      p.agentIds.sort();
      return p;
    });
  }

  stats(agents: Agent[] = this.listAgents()): FloorStats {
    const now = this.now();
    this.rates = this.rates.filter((r) => r.ts >= now - 60_000);
    let tokens = 0,
      tools = 0;
    for (const r of this.rates) r.kind === "tokens" ? (tokens += r.n) : (tools += r.n);
    const byVendor: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const activeProjects = new Set<string>();
    let active = 0;
    let cost = 0;
    let haveCost = false;
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    for (const a of agents) {
      byVendor[a.vendor] = (byVendor[a.vendor] ?? 0) + 1;
      byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
      if (a.status !== "idle" && a.status !== "done") {
        active++;
        activeProjects.add(a.projectId);
      }
      if (a.costUSD !== undefined && Date.parse(a.lastActivity) >= today.getTime()) {
        cost += a.costUSD;
        haveCost = true;
      }
    }
    const s: FloorStats = {
      agentsTotal: agents.length,
      agentsActive: active,
      projectsActive: activeProjects.size,
      tokensPerMin: tokens,
      toolCallsPerMin: tools,
      byVendor,
      byStatus,
    };
    if (haveCost) s.costUSDToday = Math.round(cost * 10000) / 10000;
    return s;
  }

  floor(): Floor {
    const agents = this.listAgents();
    return { projects: this.projects(agents), agents, stats: this.stats(agents), generatedAt: iso(this.now()) };
  }

  detail(id: string): AgentDetail | undefined {
    const a = this.agents.get(id);
    if (!a) return undefined;
    return { ...this.agentView(a), events: [...a.events] };
  }

  // ---------- change propagation ----------

  /** Send upserts for changed agents and projects. Only dirty agents are re-derived. */
  flush(): void {
    const changed: Agent[] = [];
    const visibleIds = new Set<string>();
    for (const a of this.agents.values()) {
      if (!this.visible(a)) continue;
      visibleIds.add(a.id);
      if (!a.dirty && this.views.has(a.id)) continue;
      a.dirty = false;
      const view = this.agentView(a);
      this.views.set(a.id, view);
      changed.push(view);
    }
    for (const view of changed) this.emit({ t: "agent", agent: view });
    let removed = false;
    for (const id of [...this.views.keys()]) {
      if (!visibleIds.has(id)) {
        this.views.delete(id);
        this.emit({ t: "agent_removed", id });
        removed = true;
      }
    }
    if (changed.length || removed || this.projectsSent.size === 0) this.flushProjects([...this.views.values()]);
  }

  private flushProjects(all: Agent[]): void {
    const projects = this.projects(all);
    const seen = new Set<string>();
    for (const p of projects) {
      seen.add(p.id);
      const j = JSON.stringify(p);
      if (this.projectsSent.get(p.id) !== j) {
        this.projectsSent.set(p.id, j);
        this.emit({ t: "project", project: p });
      }
    }
    for (const id of [...this.projectsSent.keys()]) {
      if (!seen.has(id)) {
        this.projectsSent.delete(id);
        this.emit({ t: "project_removed", id });
      }
    }
  }

  /** Once a second: time-based decay can change status without any new record. */
  tickStatus(): void {
    for (const a of this.agents.values()) {
      if (!this.visible(a)) continue;
      const eff = a.effective(this.now(), this.opts, this.lookup);
      if (!a.lastEff || a.lastEff.status !== eff.status || a.lastEff.detail !== eff.detail) a.dirty = true;
    }
    this.flush();
    const s = this.stats([...this.views.values()]);
    const j = JSON.stringify(s);
    if (j !== this.lastStatsJson) {
      this.lastStatsJson = j;
      this.emit({ t: "stats", stats: s });
    }
  }

  /** Forget agents that fell out of the recency window (keeps memory flat on long runs). */
  sweep(): void {
    // Agents outside the window are hidden by visible(); keep their state so a later append
    // to the same file still has the full history behind it.
    this.flush();
  }

  health(): { ok: boolean; uptimeS: number; sources: SourceStatus[] } {
    return { ok: true, uptimeS: Math.round((this.now() - this.startedAt) / 1000), sources: this.sources };
  }
}

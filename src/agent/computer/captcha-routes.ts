/** One reCAPTCHA challenge answered by two routes in order -- the picture grid, the spoken clip -- and what became of each, typed, so the
 * record in captcha-log.jsonl says which route cleared or failed and why (never page text, an answer or a secret). */

export type RouteName = 'grid' | 'audio';
export type RouteOutcome = 'cleared' | 'failed' | 'refused' | 'timeout' | 'capped' | 'skipped';
/** Why a route ended the way it did. Every failed route carries one. */
export type RouteReason =
  | 'audio-refused-automated-queries' | 'audio-recent-refusal' | 'audio-not-offered' | 'audio-clip-unfetched' | 'stt-nothing-heard' | 'stt-mismatch'
  | 'escalated-grids' | 'sixteen-only' | 'ask-cap' | 'deadline' | 'voter-latency' | 'voters-unavailable' | 'no-clear-after-cutoff' | 'switched-to-audio' | 'other';

export interface RouteRecord {
  route: RouteName;
  outcome: RouteOutcome;
  reason?: RouteReason;
  seconds: number;
  /** Model asks made while this route was open. */
  asks: number;
  /** Audio: the speech models that answered, in order (the first is Cartesia Ink), and clips typed. */
  stt?: string[];
  clips?: number;
  /** Audio: the longest wait for one vote of this route, in seconds (grid), for voter-latency. */
  waitMax?: number;
}

/** The longest one vote may take before a route that fails is blamed on the voters, not the pictures. */
export const SLOW_VOTE_S = 30;
/** After this long on the picture grid with nothing accepted, more grids are not asked (measured 2026-12-08: nothing cleared after 240 s,
 * one run in six after 90 s) and the spoken clip is tried. */
export const GRID_CUTOFF_MS = 90_000;

export class RouteTracker {
  readonly routes: RouteRecord[] = [];
  private open: { route: RouteName; at: number; asks: number; stt: string[]; clips: number; waitMax: number } | undefined;
  constructor(private readonly asksNow: () => number = () => 0, private readonly now: () => number = Date.now) {}

  /** Start `route` unless it is the one already open; a different open route is ended as failed for `why`. */
  begin(route: RouteName, why: RouteReason = 'switched-to-audio'): void {
    if (this.open?.route === route) return;
    if (this.open) this.end('failed', why);
    this.open = { route, at: this.now(), asks: this.asksNow(), stt: [], clips: 0, waitMax: 0 };
  }
  get current(): RouteName | undefined { return this.open?.route; }
  /** How long the open route has been running (ms). */
  openFor(): number { return this.open ? this.now() - this.open.at : 0; }
  sttHeard(model: string): void { this.open?.stt.push(model); }
  clipTyped(): void { if (this.open) this.open.clips++; }
  voteWaited(seconds: number): void { if (this.open && seconds > this.open.waitMax) this.open.waitMax = seconds; }
  end(outcome: RouteOutcome, reason?: RouteReason): void {
    const open = this.open;
    if (!open) return;
    this.open = undefined;
    this.routes.push({
      route: open.route, outcome, ...(outcome !== 'cleared' ? { reason: reason ?? 'other' } : {}),
      seconds: Math.round((this.now() - open.at) / 1000), asks: Math.max(0, this.asksNow() - open.asks),
      ...(open.stt.length ? { stt: open.stt } : {}), ...(open.clips ? { clips: open.clips } : {}), ...(open.waitMax ? { waitMax: Math.round(open.waitMax) } : {}),
    });
  }
  /** The run is over: the open route ends by how the run did. */
  finish(cleared: boolean, seen: string | undefined, askStop: string | undefined, unavailable: boolean): RouteRecord[] {
    if (this.open) {
      if (cleared) this.end('cleared');
      else if (unavailable) this.end('failed', 'voters-unavailable');
      else if (askStop && /limit of/.test(askStop)) this.end('capped', 'ask-cap');
      else if (/sixteen-square grid/.test(seen ?? '')) this.end('failed', 'sixteen-only');
      else if (/time for the check ran out|out of time/i.test(seen ?? '')) this.end('timeout', this.open.route === 'grid' && this.open.waitMax >= SLOW_VOTE_S ? 'voter-latency' : 'deadline');
      else this.end('failed', this.open.route === 'grid' ? 'escalated-grids' : 'stt-mismatch');
    }
    return this.routes;
  }
}

/** Ink's price per audio minute (Cartesia Pro overage, voice.ts CARTESIA_INK_USD_PER_MINUTE) and the clip length the estimate assumes
 * (a reCAPTCHA clip runs about 5 s of speech). The cost field is this estimate, labelled so in the record's `sttUsd`. */
export const STT_USD_PER_CLIP = ((180 * 65) / 1_000_000) * (8 / 60);

/** A vendor transcript source. Adapters own their files and feed the Store. */
export interface Adapter {
  readonly vendor: string;
  readonly root: string;
  /** initial load of files inside the recency window */
  scan(): void;
  /** a file under root was created/changed */
  onFile(file: string): void;
  filesWatched(): number;
  /** re-check known files for changes (polling fallback / safety net) */
  poll(): void;
}

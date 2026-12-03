import fs from 'node:fs';
import path from 'node:path';
import { CompiledFilter, compileFilter } from './engine.js';
import { Logger } from '../logger.js';

export class FilterStore {
  private readonly filePath?: string;
  private readonly routeName: string;
  private readonly logger: Logger;
  private current: CompiledFilter | null = null;
  private watcher: fs.FSWatcher | null = null;
  private reloadTimer: NodeJS.Timeout | null = null;

  constructor(routeName: string, filePath: string | undefined, logger: Logger) {
    this.routeName = routeName;
    this.filePath = filePath ? path.resolve(filePath) : undefined;
    this.logger = logger;
  }

  /**
   * Initial load. Aligns with go-cqhttp behavior: if the filter file is omitted,
   * missing, or invalid on startup, logs a warning and passes all events through.
   */
  loadInitial(): void {
    if (!this.filePath) {
      this.current = null;
      return;
    }

    if (!fs.existsSync(this.filePath)) {
      this.logger.warn('Filter file not found, passing all events through (go-cqhttp behavior)', {
        route: this.routeName,
        file: this.filePath,
      });
      this.current = null;
      return;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      this.current = compileFilter(parsed);
      this.logger.info('Loaded filter rules', {
        route: this.routeName,
        file: this.filePath,
      });
    } catch (err) {
      this.logger.warn(
        'Failed to load filter file, passing all events through (go-cqhttp behavior)',
        {
          route: this.routeName,
          file: this.filePath,
          error: err instanceof Error ? err.message : String(err),
        }
      );
      this.current = null;
    }
  }

  /**
   * Watch parent directory so atomic editor saves (write temp + rename) trigger hot reload.
   */
  startWatching(): void {
    if (!this.filePath || this.watcher) return;

    const dir = path.dirname(this.filePath);
    const targetName = path.basename(this.filePath);

    if (!fs.existsSync(dir)) {
      this.logger.warn('Filter directory does not exist, hot reload disabled', {
        route: this.routeName,
        dir,
      });
      return;
    }

    try {
      this.watcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && filename.toString() !== targetName) {
          return;
        }
        this.scheduleReload();
      });
      this.watcher.on('error', (err) => {
        this.logger.warn('Filter file watcher error', {
          route: this.routeName,
          file: this.filePath,
          error: err.message,
        });
      });
    } catch (err) {
      this.logger.warn('Unable to watch filter directory', {
        route: this.routeName,
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private scheduleReload(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
    }
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.reload();
    }, 150);
  }

  private reload(): void {
    if (!this.filePath) return;

    if (!fs.existsSync(this.filePath)) {
      this.logger.warn('Filter file removed, disabling filter (passing all events through)', {
        route: this.routeName,
        file: this.filePath,
      });
      this.current = null;
      return;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      const compiled = compileFilter(parsed);
      this.current = compiled;
      this.logger.info('Hot-reloaded filter rules', {
        route: this.routeName,
        file: this.filePath,
      });
    } catch (err) {
      this.logger.error('Filter hot-reload failed, keeping previous valid rules', {
        route: this.routeName,
        file: this.filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  match(event: unknown): boolean {
    if (!this.current) return true;
    return this.current.match(event);
  }

  close(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }
}

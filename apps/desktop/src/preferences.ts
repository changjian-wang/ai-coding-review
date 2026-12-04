import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { defaultPreferences, parsePreferences } from './contracts.ts';
import type { CheckId, Preferences } from './contracts.ts';

export class PreferenceStore {
  private value: Preferences | null = null;
  private writes: Promise<void> = Promise.resolve();
  readonly path: string;

  constructor(path: string) { this.path = path; }

  async load(): Promise<Preferences> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      this.value = defaultPreferences();
      await this.persist(this.value);
      return this.snapshot();
    }
    this.value = parsePreferences(JSON.parse(text));
    return this.snapshot();
  }
  snapshot(): Preferences {
    if (!this.value) throw new Error('本机偏好尚未成功加载。');
    return structuredClone(this.value);
  }
  setModel(model: string): Promise<Preferences> {
    return this.update((value) => ({ ...value, selectedModel: model }));
  }
  savePolicy(enabledChecks: CheckId[], repositoryInstructions: Record<string, string>): Promise<Preferences> {
    return this.update((value) => ({
      ...value,
      reviewPolicy: { revision: value.reviewPolicy.revision + 1, enabledChecks, repositoryInstructions },
    }));
  }
  private update(change: (value: Preferences) => Preferences): Promise<Preferences> {
    const result = this.writes.then(async () => {
      const next = parsePreferences(change(this.snapshot()));
      await this.persist(next);
      this.value = next;
      return this.snapshot();
    });
    // Recover the queue, while returning the original rejection to the caller.
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }
  private async persist(value: Preferences): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, this.path);
  }
}

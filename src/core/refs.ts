import type { ElementRef, RefEntry } from '../shared/protocol.js';

export class RefRegistry {
  private readonly perTab = new Map<
    number,
    {
      generation: number;
      refs: Map<ElementRef, RefEntry>;
    }
  >();

  beginSnapshot(tabId: number): number {
    const prev = this.perTab.get(tabId);
    const generation = (prev?.generation ?? 0) + 1;
    this.perTab.set(tabId, {
      generation,
      refs: new Map(),
    });
    return generation;
  }

  register(tabId: number, entry: Omit<RefEntry, 'ref' | 'tabId' | 'generation'>): ElementRef {
    let bucket = this.perTab.get(tabId);
    if (!bucket) {
      bucket = { generation: 1, refs: new Map() };
      this.perTab.set(tabId, bucket);
    }
    const ref = `e${bucket.refs.size + 1}`;
    bucket.refs.set(ref, {
      ...entry,
      ref,
      tabId,
      generation: bucket.generation,
    });
    return ref;
  }

  resolve(tabId: number, ref: ElementRef): RefEntry | undefined {
    return this.perTab.get(tabId)?.refs.get(ref);
  }

  getGeneration(tabId: number): number {
    return this.perTab.get(tabId)?.generation ?? 0;
  }

  getRefCount(tabId: number): number {
    return this.perTab.get(tabId)?.refs.size ?? 0;
  }

  clearTab(tabId: number): void {
    this.perTab.delete(tabId);
  }
}

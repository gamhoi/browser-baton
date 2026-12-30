import type { ElementRef, RefEntry } from '../shared/protocol.js';

interface TabRefBucket {
  generation: number;
  navSeq?: number;
  nextId: number;
  refs: Map<ElementRef, RefEntry>;
  nodeKeyToRef: Map<string, ElementRef>;
  prevNodeKeyToRef: Map<string, ElementRef>;
}

function makeNodeKey(entry: {
  sessionId?: string;
  frameId: string;
  loaderId?: string;
  backendNodeId: number;
}): string {
  return `${entry.sessionId ?? ''}:${entry.frameId}:${entry.loaderId ?? ''}:${entry.backendNodeId}`;
}

export class RefRegistry {
  private readonly perTab = new Map<number, TabRefBucket>();

  beginSnapshot(tabId: number, navSeq?: number): number {
    const prev = this.perTab.get(tabId);
    const generation = (prev?.generation ?? 0) + 1;
    const sameDoc =
      prev !== undefined && navSeq !== undefined && prev.navSeq === navSeq;

    if (sameDoc) {
      this.perTab.set(tabId, {
        generation,
        navSeq,
        nextId: prev.nextId,
        refs: new Map(),
        nodeKeyToRef: new Map(),
        prevNodeKeyToRef: prev.nodeKeyToRef,
      });
    } else {
      this.perTab.set(tabId, {
        generation,
        navSeq,
        nextId: 1,
        refs: new Map(),
        nodeKeyToRef: new Map(),
        prevNodeKeyToRef: new Map(),
      });
    }
    return generation;
  }

  register(tabId: number, entry: Omit<RefEntry, 'ref' | 'tabId' | 'generation'>): ElementRef {
    let bucket = this.perTab.get(tabId);
    if (!bucket) {
      bucket = {
        generation: 1,
        nextId: 1,
        refs: new Map(),
        nodeKeyToRef: new Map(),
        prevNodeKeyToRef: new Map(),
      };
      this.perTab.set(tabId, bucket);
    }

    const nodeKey = makeNodeKey(entry);
    const existingInCurrent = bucket.nodeKeyToRef.get(nodeKey);
    if (existingInCurrent) {
      return existingInCurrent;
    }

    const reusedRef = bucket.prevNodeKeyToRef.get(nodeKey);
    const ref = reusedRef ?? `e${bucket.nextId++}`;
    bucket.nodeKeyToRef.set(nodeKey, ref);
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

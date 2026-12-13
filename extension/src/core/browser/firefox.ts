// Firefox MV3 implementation of the Browser Adapter over browser.bookmarks.
//
// Key differences from Chromium handled here so the sync core stays browser-agnostic:
// 1. Permanent root IDs are fixed 12-char GUIDs (`root________`, `toolbar_____`,
//    `menu________`, `unfiled_____`, `mobile______`) and carry no `folderType`.
// 2. Firefox exposes `type: 'separator'` nodes that have no canonical equivalent;
//    we filter them out of reads/events and translate logical indices around them
//    when creating or moving items.
// 3. `bookmarks.move` interprets `destination.index` as the post-removal index
//    for same-parent moves (unlike Chrome's pre-removal index), so no +1 shift
//    is applied for forward moves.
// 4. Policy-managed folders carry `unmodifiable: 'managed'` (a string, not boolean).

import type { NodeType } from '../protocol/types';
import type { BrowserAdapter, BrowserNode } from './types';

export type FirefoxBookmarkType = 'bookmark' | 'folder' | 'separator';

/** Structural subset of browser.bookmarks.BookmarkTreeNode in Firefox. */
export interface FirefoxBookmarkNode {
  id: string;
  parentId?: string;
  title: string;
  url?: string;
  index?: number;
  type?: FirefoxBookmarkType;
  unmodifiable?: 'managed' | boolean;
}

/** Structural subset of the browser.bookmarks namespace in Firefox. */
export interface FirefoxBookmarksApi {
  get(idOrIds: string | string[]): Promise<FirefoxBookmarkNode[]>;
  getChildren(id: string): Promise<FirefoxBookmarkNode[]>;
  create(bookmark: {
    parentId?: string;
    title?: string;
    url?: string;
    index?: number;
    type?: FirefoxBookmarkType;
  }): Promise<FirefoxBookmarkNode>;
  update(id: string, changes: { title?: string; url?: string }): Promise<FirefoxBookmarkNode>;
  move(id: string, destination: { parentId?: string; index?: number }): Promise<FirefoxBookmarkNode>;
  remove(id: string): Promise<void>;
  removeTree(id: string): Promise<void>;
  onCreated: FirefoxEvent<(id: string, node: FirefoxBookmarkNode) => void>;
  onChanged: FirefoxEvent<(id: string, info: { title: string; url?: string }) => void>;
  onMoved: FirefoxEvent<(id: string, info: { parentId: string; index: number; oldParentId: string }) => void>;
  onRemoved: FirefoxEvent<(id: string, info: { parentId: string; index: number; node: FirefoxBookmarkNode }) => void>;
}

interface FirefoxEvent<T extends (...args: never[]) => void> {
  addListener(cb: T): void;
  removeListener(cb: T): void;
}

/** Firefox fixed root GUIDs mapped onto canonical BrowserNode.folderType values. */
export const FIREFOX_ROOT_IDS = {
  HIDDEN_ROOT: 'root________',
  TOOLBAR: 'toolbar_____',
  MENU: 'menu________',
  UNFILED: 'unfiled_____',
  MOBILE: 'mobile______',
} as const;

export const FIREFOX_ROOT_FOLDER_TYPES: Record<string, string> = {
  [FIREFOX_ROOT_IDS.TOOLBAR]: 'bookmarks-bar',
  [FIREFOX_ROOT_IDS.MENU]: 'other',
  [FIREFOX_ROOT_IDS.UNFILED]: 'other',
  [FIREFOX_ROOT_IDS.MOBILE]: 'mobile',
};

function isSeparator(n: FirefoxBookmarkNode): boolean {
  return n.type === 'separator';
}

function isUnmodifiable(n: FirefoxBookmarkNode): boolean {
  return n.unmodifiable === 'managed' || n.unmodifiable === true;
}

function toNode(n: FirefoxBookmarkNode, logicalIndex?: number): BrowserNode {
  const type: NodeType = n.type === 'folder' || (n.type == null && n.url == null) ? 'folder' : 'bookmark';
  const folderType = FIREFOX_ROOT_FOLDER_TYPES[n.id];
  const unmodifiable = isUnmodifiable(n);
  return {
    id: n.id,
    parentId: n.parentId ?? null,
    title: n.title ?? '',
    url: type === 'bookmark' ? (n.url ?? null) : null,
    type,
    index: logicalIndex ?? n.index ?? 0,
    ...(folderType ? { folderType } : {}),
    ...(unmodifiable ? { unmodifiable: true } : {}),
  };
}

function isUnknownItemId(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /bookmark not found|no item with the given id|non-?existant item id|cannot find\b|not found/i.test(
    message,
  );
}

/**
 * Translate a logical child index (counting only non-separator, non-unmodifiable
 * siblings) into Firefox's raw child index.
 */
function logicalToRawIndex(
  rawSiblings: FirefoxBookmarkNode[],
  logicalIndex: number,
  excludeId?: string,
): number {
  const filtered = excludeId ? rawSiblings.filter((n) => n.id !== excludeId) : rawSiblings;
  if (logicalIndex <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < filtered.length; i++) {
    const item = filtered[i]!;
    if (!isSeparator(item) && !isUnmodifiable(item)) {
      if (seen === logicalIndex) return i;
      seen++;
    }
  }
  return filtered.length;
}

export function createFirefoxAdapter(api: FirefoxBookmarksApi): BrowserAdapter {
  const getNode = async (id: string): Promise<BrowserNode | null> => {
    let nodes: FirefoxBookmarkNode[];
    try {
      nodes = await api.get(id);
    } catch (err) {
      if (isUnknownItemId(err)) return null;
      throw err;
    }
    const [n] = nodes;
    if (!n || isSeparator(n)) return null;
    return toNode(n);
  };

  return {
    getNode,
    getChildren: async (parentId) => {
      const raw = await api.getChildren(parentId);
      const visible: BrowserNode[] = [];
      for (const n of raw) {
        if (isSeparator(n) || isUnmodifiable(n)) continue;
        visible.push(toNode(n, visible.length));
      }
      return visible;
    },
    create: async (parentId, details) => {
      let rawIndex: number | undefined;
      if (details.index != null) {
        const rawSiblings = await api.getChildren(parentId);
        rawIndex = logicalToRawIndex(rawSiblings, details.index);
      }
      const created = await api.create({
        parentId,
        title: details.title,
        url: details.url,
        type: details.url == null ? 'folder' : 'bookmark',
        ...(rawIndex == null ? {} : { index: rawIndex }),
      });
      return toNode(created);
    },
    update: async (id, changes) => {
      await api.update(id, changes);
    },
    move: async (id, parentId, index) => {
      let rawIndex: number | undefined;
      if (index != null) {
        const rawSiblings = await api.getChildren(parentId);
        // Firefox bookmarks.move already uses post-removal indices for same-parent
        // moves, so we only map logical -> raw excluding the moved item itself.
        rawIndex = logicalToRawIndex(rawSiblings, Math.max(0, index), id);
      }
      await api.move(id, {
        parentId,
        ...(rawIndex == null ? {} : { index: rawIndex }),
      });
    },
    removeBookmark: async (id) => {
      await api.remove(id);
    },
    removeSubtree: async (id) => {
      await api.removeTree(id);
    },
    onCreated: (h) => {
      const l = (_id: string, node: FirefoxBookmarkNode) => {
        if (!isSeparator(node) && !isUnmodifiable(node)) h(toNode(node));
      };
      api.onCreated.addListener(l);
      return () => api.onCreated.removeListener(l);
    },
    onChanged: (h) => {
      const l = async (id: string) => {
        const node = await getNode(id);
        if (node && !node.unmodifiable) h(node);
      };
      api.onChanged.addListener(l);
      return () => api.onChanged.removeListener(l);
    },
    onMoved: (h) => {
      const l = async (id: string, info: { oldParentId: string }) => {
        const node = await getNode(id);
        if (node && !node.unmodifiable) h(node, info.oldParentId);
      };
      api.onMoved.addListener(l);
      return () => api.onMoved.removeListener(l);
    },
    onRemoved: (h) => {
      const l = (id: string, info: { parentId: string; index: number; node: FirefoxBookmarkNode }) => {
        if (isSeparator(info.node) || isUnmodifiable(info.node)) return;
        h(toNode({ ...info.node, id, parentId: info.parentId, index: info.index }));
      };
      api.onRemoved.addListener(l);
      return () => api.onRemoved.removeListener(l);
    },
  };
}

// A stand-in for Firefox's browser.bookmarks that models Firefox-specific rules:
// - Fixed root GUIDs (`root________`, `toolbar_____`, `menu________`, `unfiled_____`, `mobile______`)
// - `type: 'separator'` nodes
// - `unmodifiable: 'managed'` policy folders
// - Post-removal `destination.index` semantics on same-parent `move`

import {
  FIREFOX_ROOT_FOLDER_TYPES,
  FIREFOX_ROOT_IDS,
  type FirefoxBookmarkNode,
  type FirefoxBookmarkType,
  type FirefoxBookmarksApi,
} from '../core/browser/firefox';

export interface FirefoxTreeSeed {
  id: string;
  parentId?: string;
  title: string;
  url?: string;
  index?: number;
  type?: FirefoxBookmarkType;
  unmodifiable?: 'managed';
}

class FirefoxError extends Error {}

const isHiddenRoot = (node: FirefoxBookmarkNode): boolean =>
  node.id === FIREFOX_ROOT_IDS.HIDDEN_ROOT || node.parentId == null;

const isPermanentContainer = (node: FirefoxBookmarkNode): boolean =>
  node.id in FIREFOX_ROOT_FOLDER_TYPES;

function notFound(id: string): FirefoxError {
  return new FirefoxError(`Bookmark not found (id: ${id})`);
}

function refused(verb: string, reason: string): FirefoxError {
  return new FirefoxError(`bookmarks.${verb}: ${reason}`);
}

export interface FakeFirefox extends FirefoxBookmarksApi {
  tree(): FirefoxBookmarkNode[];
  seedNode(node: FirefoxTreeSeed): void;
}

export function createFakeFirefoxApi(): FakeFirefox {
  const nodes = new Map<string, FirefoxBookmarkNode>();
  let nextId = 100;

  const childrenOf = (parentId: string): FirefoxBookmarkNode[] =>
    [...nodes.values()]
      .filter((n) => n.parentId === parentId)
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  const mustGet = (id: string): FirefoxBookmarkNode => {
    const n = nodes.get(id);
    if (!n) throw notFound(id);
    return n;
  };

  const chain = (node: FirefoxBookmarkNode): FirefoxBookmarkNode[] => {
    const out: FirefoxBookmarkNode[] = [];
    let cur: FirefoxBookmarkNode | undefined = node;
    while (cur) {
      out.push(cur);
      cur = cur.parentId == null ? undefined : nodes.get(cur.parentId);
    }
    return out;
  };

  const policyLocked = (node: FirefoxBookmarkNode): boolean =>
    chain(node).some((n) => n.unmodifiable === 'managed');

  const guardItem = (verb: string, node: FirefoxBookmarkNode): void => {
    if (isHiddenRoot(node) || isPermanentContainer(node)) {
      throw refused(verb, 'The bookmark root cannot be modified');
    }
    if (policyLocked(node)) {
      throw refused(verb, 'Bookmark is managed by enterprise policy');
    }
  };

  const guardContents = (verb: string, folder: FirefoxBookmarkNode): void => {
    if (isHiddenRoot(folder)) {
      throw refused(verb, 'The bookmark root cannot be modified');
    }
    if (policyLocked(folder)) {
      throw refused(verb, 'Bookmark is managed by enterprise policy');
    }
  };

  const renumber = (parentId: string) => {
    childrenOf(parentId).forEach((n, i) => {
      n.index = i;
    });
  };

  const insert = (node: FirefoxBookmarkNode, index: number | undefined) => {
    const siblings = childrenOf(node.parentId!);
    const at = index == null ? siblings.length : Math.max(0, Math.min(index, siblings.length));
    siblings.splice(at, 0, node);
    siblings.forEach((n, i) => {
      n.index = i;
    });
    nodes.set(node.id, node);
  };

  const api: FakeFirefox = {
    tree: () => [...nodes.values()],
    seedNode: (seed) => {
      const inferredType: FirefoxBookmarkType =
        seed.type ?? (seed.url == null ? 'folder' : 'bookmark');
      const node: FirefoxBookmarkNode = {
        id: seed.id,
        parentId: seed.parentId,
        title: seed.title,
        url: seed.url,
        type: inferredType,
        index: seed.index ?? childrenOf(seed.parentId ?? '').length,
        ...(seed.unmodifiable ? { unmodifiable: seed.unmodifiable } : {}),
      };
      nodes.set(node.id, node);
    },
    get: async (idOrIds) => {
      const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
      return ids.map(mustGet);
    },
    getChildren: async (id) => childrenOf(mustGet(id).id),
    create: async ({ parentId, title, url, index, type }) => {
      const targetParent = parentId ?? FIREFOX_ROOT_IDS.UNFILED;
      guardContents('create', mustGet(targetParent));
      const resolvedType: FirefoxBookmarkType = type ?? (url == null ? 'folder' : 'bookmark');
      const node: FirefoxBookmarkNode = {
        id: `ff_${nextId++}`,
        parentId: targetParent,
        title: title ?? '',
        url,
        type: resolvedType,
        index: 0,
      };
      insert(node, index);
      return node;
    },
    update: async (id, changes) => {
      const node = mustGet(id);
      guardItem('update', node);
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined) node.url = changes.url;
      return node;
    },
    move: async (id, destination) => {
      const node = mustGet(id);
      const targetParent = destination.parentId ?? node.parentId!;
      const dest = mustGet(targetParent);
      guardItem('move', node);
      guardContents('move', dest);
      const oldParent = node.parentId!;
      const sameParent = oldParent === targetParent;
      const oldSiblings = childrenOf(oldParent);
      const remaining = oldSiblings.filter((n) => n.id !== id);
      if (!sameParent) remaining.forEach((n, i) => (n.index = i));
      const siblings = sameParent ? remaining : childrenOf(targetParent);
      // Real Firefox bookmarks.move applies destination.index AFTER removing
      // the moved item from its old position.
      const at =
        destination.index == null
          ? siblings.length
          : Math.max(0, Math.min(destination.index, siblings.length));
      siblings.splice(at, 0, node);
      siblings.forEach((n, i) => {
        n.index = i;
        n.parentId = targetParent;
      });
      nodes.set(id, { ...node, parentId: targetParent });
      return nodes.get(id)!;
    },
    remove: async (id) => {
      const node = mustGet(id);
      guardItem('remove', node);
      if (childrenOf(node.id).length > 0) {
        throw new FirefoxError('bookmarks.remove: Cannot remove a non-empty folder.');
      }
      const parentId = node.parentId!;
      nodes.delete(id);
      renumber(parentId);
    },
    removeTree: async (id) => {
      const node = mustGet(id);
      guardItem('removeTree', node);
      const drop = (n: FirefoxBookmarkNode) => {
        for (const child of childrenOf(n.id)) drop(child);
        nodes.delete(n.id);
      };
      const parentId = node.parentId!;
      drop(node);
      renumber(parentId);
    },
    onCreated: { addListener: () => {}, removeListener: () => {} },
    onChanged: { addListener: () => {}, removeListener: () => {} },
    onMoved: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
  };

  return api;
}

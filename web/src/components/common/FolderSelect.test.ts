import { describe, expect, it } from 'vitest';
import type { Node, RootSlot } from '@pontis/api';
import { buildFolderOptions, parentRefToValue, valueToParentRef } from './FolderSelect';

function folder(id: string, title: string, parent_id: string | null = null, position = 0): Node {
  return {
    id,
    space_id: 'sp-1',
    parent_id,
    root_key: parent_id ? null : 'main',
    type: 'folder',
    title,
    url: null,
    position,
    created_revision: 1,
    title_revision: 1,
    url_revision: 1,
    structure_revision: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

function bookmark(id: string, title: string, parent_id: string | null = null, position = 0): Node {
  return {
    id,
    space_id: 'sp-1',
    parent_id,
    root_key: parent_id ? null : 'main',
    type: 'bookmark',
    title,
    url: 'https://example.com',
    position,
    created_revision: 1,
    title_revision: 1,
    url_revision: 1,
    structure_revision: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

describe('FolderSelect helpers', () => {
  const rootSlots: RootSlot[] = [
    { key: 'main', display_name: '书签栏', space_id: 'sp-1', position: 0, created_at: '2026-01-01T00:00:00Z' },
  ];

  const nodes: Node[] = [
    folder('f1', '开发', null, 0),
    folder('f2', '前端', 'f1', 0),
    folder('f3', '设计', null, 1),
    bookmark('b1', 'MDN', 'f2', 0),
  ];

  it('builds root slots followed by hierarchical folder paths', () => {
    const opts = buildFolderOptions({ nodes, rootSlots });
    expect(opts.map((o) => ({ value: o.value, label: o.label, depth: o.depth }))).toEqual([
      { value: 'root:main', label: '根目录 / 书签栏', depth: 0 },
      { value: 'node:f1', label: '开发', depth: 1 },
      { value: 'node:f2', label: '开发 / 前端', depth: 2 },
      { value: 'node:f3', label: '设计', depth: 1 },
    ]);
  });

  it('excludes forbidden folder subtrees when moving folders', () => {
    const opts = buildFolderOptions({
      nodes,
      rootSlots,
      excludeIds: new Set(['f1', 'f2']),
    });
    expect(opts.map((o) => o.value)).toEqual(['root:main', 'node:f3']);
  });

  it('supports folder-only mode without root slots', () => {
    const opts = buildFolderOptions({ nodes, includeRoots: false });
    expect(opts.map((o) => ({ value: o.value, depth: o.depth }))).toEqual([
      { value: 'node:f1', depth: 0 },
      { value: 'node:f2', depth: 1 },
      { value: 'node:f3', depth: 0 },
    ]);
  });

  it('uses fallbackRootLabel when rootSlots is empty', () => {
    const opts = buildFolderOptions({
      nodes: [],
      rootSlots: [],
      fallbackRootLabel: '空间根目录',
    });
    expect(opts).toHaveLength(1);
    expect(opts[0]).toMatchObject({ value: 'root:', label: '空间根目录', parent: { type: 'root' } });
  });

  it('round-trips ParentRef values cleanly', () => {
    expect(valueToParentRef(parentRefToValue({ type: 'root', key: 'main' }))).toEqual({
      type: 'root',
      key: 'main',
    });
    expect(valueToParentRef(parentRefToValue({ type: 'node', id: 'f2' }))).toEqual({
      type: 'node',
      id: 'f2',
    });
    expect(valueToParentRef('root:')).toEqual({ type: 'root', key: undefined });
  });
});

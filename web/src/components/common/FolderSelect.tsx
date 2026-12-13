import { useMemo } from 'react';
import { Select, Text, type SelectProps } from '@mantine/core';
import { IconFolder } from '@tabler/icons-react';
import type { Node, ParentRef, RootSlot } from '@pontis/api';
import { buildTreeIndex, listFolders, pathTitles, type TreeIndex } from '../../features/explorer';
import { tokens } from '../../styles/semantic-tokens.css';

export interface FolderOption {
  value: string;
  label: string;
  name: string;
  depth: number;
  parent: ParentRef;
  isRoot: boolean;
}

export interface BuildFolderOptionsParams {
  nodes?: Node[];
  index?: TreeIndex;
  rootSlots?: RootSlot[];
  /** Include root slots at the top of the option list. Defaults to true. */
  includeRoots?: boolean;
  /** Fallback root option when includeRoots is true and rootSlots is empty. */
  fallbackRootLabel?: string;
  /** Folder ids to exclude (e.g. folders being moved and their descendants). */
  excludeIds?: ReadonlySet<string>;
}

export function parentRefToValue(parent: ParentRef): string {
  return parent.type === 'root' ? `root:${parent.key ?? ''}` : `node:${parent.id}`;
}

export function valueToParentRef(value: string): ParentRef {
  if (value.startsWith('node:')) {
    return { type: 'node', id: value.slice(5) };
  }
  const key = value.startsWith('root:') ? value.slice(5) : value;
  return { type: 'root', key: key || undefined };
}

/**
 * Build a stable, path-qualified option list for choosing a folder (or root
 * slot) across modals. Keeps tree order with depth metadata so the dropdown
 * shows hierarchy while searchable filtering still matches full paths.
 */
export function buildFolderOptions({
  nodes = [],
  index,
  rootSlots = [],
  includeRoots = true,
  fallbackRootLabel,
  excludeIds,
}: BuildFolderOptionsParams): FolderOption[] {
  const options: FolderOption[] = [];

  if (includeRoots) {
    for (const slot of rootSlots) {
      const name = slot.display_name || '根目录';
      const parent: ParentRef = { type: 'root', key: slot.key };
      options.push({
        value: parentRefToValue(parent),
        label: `根目录 / ${name}`,
        name,
        depth: 0,
        parent,
        isRoot: true,
      });
    }
    if (options.length === 0 && fallbackRootLabel) {
      const parent: ParentRef = { type: 'root' };
      options.push({
        value: parentRefToValue(parent),
        label: fallbackRootLabel,
        name: fallbackRootLabel,
        depth: 0,
        parent,
        isRoot: true,
      });
    }
  }

  const tree = index ?? buildTreeIndex(nodes);
  for (const { node, depth } of listFolders(tree, excludeIds)) {
    const parent: ParentRef = { type: 'node', id: node.id };
    const fullPath = pathTitles(tree, node.id).join(' / ');
    options.push({
      value: parentRefToValue(parent),
      label: fullPath || node.title,
      name: node.title,
      depth: includeRoots ? depth + 1 : depth,
      parent,
      isRoot: false,
    });
  }

  return options;
}

export interface FolderSelectProps
  extends Omit<SelectProps, 'data' | 'value' | 'onChange' | 'renderOption'> {
  options: FolderOption[];
  value: string | null;
  onChange: (value: string | null, option?: FolderOption) => void;
}

/**
 * Unified folder picker for Web modals. Displays folder hierarchy with subtle
 * indentation and full path context while preserving full-path searchability.
 */
export default function FolderSelect({
  options,
  value,
  onChange,
  searchable = true,
  nothingFoundMessage = '没有匹配的文件夹',
  ...rest
}: FolderSelectProps) {
  const byValue = useMemo(() => {
    const map = new Map<string, FolderOption>();
    for (const opt of options) map.set(opt.value, opt);
    return map;
  }, [options]);

  const data = useMemo(
    () => options.map((o) => ({ value: o.value, label: o.label })),
    [options],
  );

  return (
    <Select
      {...rest}
      data={data}
      value={value}
      searchable={searchable}
      nothingFoundMessage={nothingFoundMessage}
      onChange={(next) => onChange(next, next ? byValue.get(next) : undefined)}
      renderOption={({ option }) => {
        const meta = byValue.get(option.value);
        if (!meta) return option.label;
        const indent = Math.min(meta.depth, 6) * 12;
        return (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              paddingLeft: indent,
              minWidth: 0,
              width: '100%',
            }}
          >
            <IconFolder
              size={13}
              stroke={1.6}
              style={{
                color: meta.isRoot ? tokens.textSecondary : 'var(--mantine-color-accentBlue-6)',
                flexShrink: 0,
              }}
            />
            <div style={{ minWidth: 0, flex: 1 }}>
              <Text fz={13} truncate lh={1.3}>
                {meta.isRoot ? meta.label : meta.name}
              </Text>
              {!meta.isRoot && meta.label !== meta.name && (
                <Text fz={11} c="dimmed" truncate lh={1.2}>
                  {meta.label}
                </Text>
              )}
            </div>
          </div>
        );
      }}
    />
  );
}

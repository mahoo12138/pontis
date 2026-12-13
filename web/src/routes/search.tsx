import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQueries } from '@tanstack/react-query';
import { Group, SegmentedControl, Select, Skeleton, Text, TextInput, Badge } from '@mantine/core';
import { IconSearch, IconFolder, IconBookmark } from '@tabler/icons-react';
import type { Node } from '@pontis/api';
import { listNodes } from '@pontis/api/endpoints/nodes';
import Header from '../components/app-shell/Header';
import ErrorState from '../components/common/ErrorState';
import { contentRegion } from '../styles/app-shell.css';
import { explorerContainer, explorerRow, explorerRowTitle } from '../styles/explorer.css';
import { tokens } from '../styles/semantic-tokens.css';
import { extractHost, formatShortTime } from '../lib/format';
import { useSpaces } from '../hooks/use-spaces';
import { requestFocusNode } from '../components/command-palette/CommandPalette';

type SearchType = 'all' | 'bookmark' | 'folder';

interface Hit {
  node: Node;
  spaceName: string;
  path: string;
  host: string;
  score: number;
}

function scoreMatch(titleLower: string, hostLower: string, urlLower: string, q: string): number {
  if (!q) return 0;
  if (titleLower === q) return 100;
  if (titleLower.startsWith(q)) return 80;
  if (titleLower.includes(q)) return 60;
  if (hostLower && hostLower.includes(q)) return 40;
  if (urlLower.includes(q)) return 20;
  return 0;
}

export default function SearchPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const rawQ = params.get('q') ?? '';
  const q = rawQ.trim().toLowerCase();
  const typeParam = params.get('type');
  const type: SearchType = typeParam === 'bookmark' || typeParam === 'folder' ? typeParam : 'all';
  const spaceFilter = params.get('space') ?? '';
  const hostFilter = (params.get('host') ?? '').trim().toLowerCase();

  const updateParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  const { data: spacesData } = useSpaces();
  const spaces = spacesData?.spaces ?? [];
  const targetSpaces = spaceFilter ? spaces.filter((s) => s.id === spaceFilter) : spaces;

  // One node query per space; keys match useNodes so caches stay shared.
  const nodeQueries = useQueries({
    queries: targetSpaces.map((s) => ({
      queryKey: ['spaces', s.id, 'nodes'],
      queryFn: () => listNodes(s.id),
      staleTime: 30_000,
    })),
  });
  const isLoading = nodeQueries.some((r) => r.isLoading);
  const isError = nodeQueries.some((r) => r.isError);
  // Many spaces feed one list; naming the first failure is what tells a
  // contract mismatch apart from a space that simply is not there.
  const firstError = nodeQueries.find((r) => r.error)?.error;

  const hits = useMemo<Hit[]>(() => {
    if (!q && !hostFilter) return [];
    const out: Hit[] = [];
    targetSpaces.forEach((space, i) => {
      const nodes = nodeQueries[i]?.data?.nodes ?? [];
      const byId = new Map<string, Node>();
      for (const n of nodes) byId.set(n.id, n);

      const pathOf = (node: Node): string => {
        const parts: string[] = [];
        let cur = node.parent_id ? byId.get(node.parent_id) : undefined;
        let guard = 0;
        while (cur && guard < 32) {
          parts.unshift(cur.title || '未命名文件夹');
          cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
          guard++;
        }
        return parts.length > 0 ? parts.join(' / ') : '';
      };

      for (const node of nodes) {
        if (type !== 'all' && node.type !== type) continue;
        const host = node.type === 'bookmark' ? extractHost(node.url ?? '') : '';
        const hostLower = host.toLowerCase();
        if (hostFilter && !hostLower.includes(hostFilter)) continue;

        const titleLower = node.title.toLowerCase();
        const urlLower = (node.url ?? '').toLowerCase();
        const score = q ? scoreMatch(titleLower, hostLower, urlLower, q) : 10;
        if (score === 0) continue;

        out.push({ node, spaceName: space.name, path: pathOf(node), host, score });
      }
    });
    out.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.node.updated_at.localeCompare(a.node.updated_at);
    });
    return out;
  }, [q, type, hostFilter, targetSpaces, nodeQueries]);

  // The target explorer may mount after this event fires; the pending
  // handoff covers that, the event covers same-space navigation.
  const openHit = (hit: Hit) => {
    requestFocusNode(hit.node.id);
    navigate(`/spaces/${hit.node.space_id}`);
  };

  return (
    <>
      <Header breadcrumb="搜索" />
      <div className={contentRegion} style={{ padding: '16px 24px' }}>
        <Group gap="sm" align="center" wrap="wrap" style={{ marginBottom: 16 }}>
          <TextInput
            autoFocus
            value={rawQ}
            placeholder="在所有空间中搜索…"
            leftSection={<IconSearch size={14} stroke={1.5} />}
            w={320}
            onChange={(e) => updateParam('q', e.currentTarget.value)}
            styles={{ input: { height: '34px', fontSize: '13px' } }}
          />
          <Select
            size="xs"
            w={160}
            clearable
            placeholder="全部空间"
            value={spaceFilter || null}
            onChange={(v) => updateParam('space', v ?? '')}
            data={spaces.map((s) => ({ value: s.id, label: s.name }))}
            styles={{ input: { height: '34px', fontSize: '13px' } }}
          />
          <TextInput
            value={params.get('host') ?? ''}
            placeholder="按域名筛选（如 github.com）"
            w={200}
            onChange={(e) => updateParam('host', e.currentTarget.value)}
            styles={{ input: { height: '34px', fontSize: '13px' } }}
          />
          <SegmentedControl
            size="xs"
            value={type}
            onChange={(v) => updateParam('type', v === 'all' ? '' : v)}
            data={[
              { label: '全部', value: 'all' },
              { label: '书签', value: 'bookmark' },
              { label: '文件夹', value: 'folder' },
            ]}
            styles={{ root: { backgroundColor: tokens.hoverBg } }}
          />
        </Group>

        {isError ? (
          <ErrorState error={firstError} onRetry={() => void Promise.all(nodeQueries.map((r) => r.refetch()))} />
        ) : isLoading ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} height={38} />
            ))}
          </div>
        ) : !q && !hostFilter ? (
          <EmptyHint
            icon={<IconSearch size={32} stroke={1.2} />}
            title="搜索所有空间"
            body="输入关键词或域名，匹配书签标题、目录路径与链接。"
          />
        ) : hits.length === 0 ? (
          <EmptyHint
            icon={<IconSearch size={32} stroke={1.2} />}
            title="没有匹配结果"
            body="未找到符合条件的书签或文件夹。"
          />
        ) : (
          <div
            className={explorerContainer}
            style={{ border: `1px solid ${tokens.subtleBorder}`, borderRadius: 8 }}
          >
            <Text fz="xs" c="dimmed" style={{ padding: '10px 16px 6px' }}>
              {hits.length} 个结果
            </Text>
            {hits.map((hit) => {
              const { node, spaceName, path, host } = hit;
              return (
                <div
                  key={node.id}
                  className={explorerRow}
                  role="button"
                  tabIndex={0}
                  onClick={() => openHit(hit)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') openHit(hit);
                  }}
                  style={{ cursor: 'pointer' }}
                >
                  {node.type === 'folder' ? (
                    <IconFolder size={16} stroke={1.5} style={{ color: tokens.textSecondary, flexShrink: 0 }} />
                  ) : (
                    <IconBookmark size={16} stroke={1.5} style={{ color: tokens.textSecondary, flexShrink: 0 }} />
                  )}
                  <span className={explorerRowTitle}>{node.title || host || node.url || '未命名'}</span>
                  {path && (
                    <span
                      style={{
                        maxWidth: 220,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontSize: 12,
                        color: tokens.textSecondary,
                      }}
                      title={path}
                    >
                      {path}
                    </span>
                  )}
                  {node.type === 'bookmark' && (
                    <span style={{ width: 170, flexShrink: 0, fontSize: 12, color: tokens.textSecondary }}>
                      {host}
                    </span>
                  )}
                  <span style={{ flex: 1 }} />
                  <Badge variant="light" color="coolGray" styles={{ root: { fontWeight: 400 } }}>
                    {spaceName}
                  </Badge>
                  <span style={{ width: 60, textAlign: 'right', fontSize: 12, color: tokens.textSecondary }}>
                    {formatShortTime(node.updated_at)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

function EmptyHint({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        height: '60%',
        color: tokens.textSecondary,
        gap: 8,
      }}
    >
      {icon}
      <Text fz="sm">{title}</Text>
      <Text fz="xs" c="dimmed">{body}</Text>
    </div>
  );
}

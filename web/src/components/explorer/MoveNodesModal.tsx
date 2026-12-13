import { useMemo, useState } from 'react';
import { Button, Group, Modal } from '@mantine/core';
import type { Node, ParentRef, RootSlot } from '@pontis/api';
import type { TreeIndex } from '../../features/explorer';
import FolderSelect, { buildFolderOptions } from '../common/FolderSelect';

interface MoveNodesModalProps {
  opened: boolean;
  /** Rows being moved. */
  nodes: Node[];
  index: TreeIndex;
  rootSlots: RootSlot[];
  pending?: boolean;
  onClose: () => void;
  onSubmit: (parent: ParentRef, label: string) => void;
}

/**
 * Pick a folder in this space (or a root slot) as the new parent for the
 * selection. A selected folder — and everything under it — is left out of
 * the list, so a folder can never be moved inside itself.
 */
export default function MoveNodesModal({
  opened,
  nodes,
  index,
  rootSlots,
  pending,
  onClose,
  onSubmit,
}: MoveNodesModalProps) {
  const forbidden = useMemo(() => {
    const ids = new Set<string>();
    const collect = (id: string) => {
      if (ids.has(id)) return;
      ids.add(id);
      for (const child of index.childrenOf(id)) collect(child.id);
    };
    for (const node of nodes) if (node.type === 'folder') collect(node.id);
    return ids;
  }, [nodes, index]);

  const options = useMemo(
    () => buildFolderOptions({ index, rootSlots, excludeIds: forbidden }),
    [index, rootSlots, forbidden],
  );

  const [choiceKey, setChoiceKey] = useState<string | null>(null);
  const chosen = options.find((o) => o.value === choiceKey);
  // The modal unmounts its children on close but this component outlives it,
  // so the picked target is cleared by hand.
  const reset = () => setChoiceKey(null);

  return (
    <Modal
      opened={opened}
      onClose={() => {
        reset();
        onClose();
      }}
      title={`移动 ${nodes.length} 项`}
      size={400}
    >
      <FolderSelect
        label="目标文件夹"
        placeholder="选择要移动到哪个文件夹"
        options={options}
        value={choiceKey}
        onChange={(next) => setChoiceKey(next)}
      />

      <Group justify="flex-end" mt="md">
        <Button variant="subtle" onClick={() => { reset(); onClose(); }}>
          取消
        </Button>
        <Button
          disabled={!chosen}
          loading={pending}
          onClick={() => {
            if (!chosen) return;
            onSubmit(chosen.parent, chosen.label);
          }}
        >
          移动到此处
        </Button>
      </Group>
    </Modal>
  );
}
